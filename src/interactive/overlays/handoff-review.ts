// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `/handoff` review: the document, before anything is written anywhere.
 *
 * The island first shows extraction progress, then opens the exact Markdown for review.
 * Nothing is written before Enter accepts it; editing round-trips through $EDITOR.
 */

import { formatWaitClock } from "../../core/format-time.js";
import {
	type ApplicationInputTui,
	isKeyRelease,
	matchesKey,
	type OverlayHandle,
	visibleWidth,
} from "../../engine/tui.js";
import { Markdown } from "../../engine/tui-markdown.js";
import type { IslandWindow } from "../decision-island.js";
import {
	ISLAND_FRAME,
	ISLAND_MAX_WIDTH,
	islandButtons,
	islandFace,
	islandFrame,
	islandVerdict,
	wordCut,
} from "../decision-island.js";
import {
	continuousMotionAllowed,
	continuousStepMs,
	MOTION_FLOW_MS,
	MOTION_SHIMMER_STEP_MS,
	motionClockFor,
} from "../motion.js";
import { buildResponsiveHint, createCachedBody, FocusBox, showPancodeOverlayFrame } from "../overlay-frame.js";
import {
	activityCue,
	GLYPH,
	hasTruecolorMotionPalette,
	markdownTheme,
	paintBrandShimmer,
	pancodeTheme,
} from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import { scrollJump } from "./confirm-once.js";

let handoffPrepSeq = 0;

const HANDOFF_REVIEW_OVERLAY_TITLE = "Handoff review";
const HANDOFF_PREPARING_OVERLAY_TITLE = `Handoff ${GLYPH.sep} preparing`;

const HANDOFF_REVIEW_MIN_WIDTH = 44;
const HANDOFF_REVIEW_MAX_WIDTH = 100;
/** Rows of document shown at once when the frame has not said how many it has. */
const HANDOFF_REVIEW_VISIBLE_ROWS = 20;

function handoffReviewOverlayWidth(columns: number): number {
	return Math.max(HANDOFF_REVIEW_MIN_WIDTH, Math.min(HANDOFF_REVIEW_MAX_WIDTH, columns - 4));
}

/** Which extraction round the box is waiting on. */
export type HandoffPreparationStage = "reading" | "repairing";

export interface OpenHandoffReviewOverlayOptions {
	/** The document to review, or null while the extraction that draws it is still running. */
	document: string | null;
	goal: string;
	/** Live terminal width, so the box tracks the window it opened in. */
	columns: number;
	/**
	 * Hand the current document to `$EDITOR` and return what came back, or null
	 * when the edit was cancelled or no editor is configured. The caller owns
	 * stopping and restarting the TUI around the child process.
	 */
	onEdit: (current: string) => string | null;
	/** Enter: the operator accepts this exact text. */
	onAccept: (document: string) => void;
	/** Esc: the whole handoff is abandoned and nothing is written. */
	onCancel: () => void;
	now?: () => number;
}

export interface HandoffReviewOverlaySession extends OverlayHandle {
	/** The document as it currently stands, including any external edit. */
	document(): string;
	/** The extraction finished: the review takes over the same box. */
	showDocument(document: string): void;
	setPreparation(stage: HandoffPreparationStage): void;
	/** Name the route the extraction was sent on. */
	setRoute(route: string): void;
}

const CHOICES = [
	{ key: "Enter", label: ["Accept", "Accept"] },
	{ key: "e", label: ["Edit in editor", "Edit"] },
	{ key: "Esc", label: ["Stay here", "Stay"] },
] as const;

const PREPARING_CHOICES = [{ key: "Esc", label: ["Cancel", "Cancel"] }] as const;

const PREPARATION_WORDS: Readonly<Record<HandoffPreparationStage, string>> = {
	reading: "Reading this session for what the next one needs",
	repairing: "The first answer could not be read, so asking once more",
};

export function openHandoffReviewOverlay(
	tui: ApplicationInputTui,
	options: OpenHandoffReviewOverlayOptions,
): HandoffReviewOverlaySession {
	let text = options.document ?? "";
	let preparing = options.document === null;
	let stage: HandoffPreparationStage = "reading";
	let route: string | null = null;
	const now = options.now ?? Date.now;
	const openedAt = now();
	const window: IslandWindow = { scroll: 0, maxScroll: 0, pageRows: 1, buttonsShown: false };
	let settled = false;
	// One Markdown render per (document, width, skin): the review is read for
	// a while and the document changes only through the editor. Scrolling slices
	// the cached Markdown rows instead of re-parsing the whole document.
	let markdownMemo: { text: string; width: number; epoch: number; lines: string[] } | null = null;
	const body = createCachedBody((width, rows) => {
		const theme = pancodeTheme();
		const island = Math.min(width, ISLAND_MAX_WIDTH);
		const inner = Math.max(1, island - ISLAND_FRAME);
		const budget = rows > 0 ? Math.max(1, rows - 2) : HANDOFF_REVIEW_VISIBLE_ROWS;
		const goal = theme.fg("annotation", wordCut(`Goal: ${options.goal}`, inner));
		// What each answer does, on one row under the buttons: the longest form that fits, never a block of prose.
		const said = preparing
			? ["Cancel stops the extraction; nothing is written", "Cancel writes nothing"]
			: [`Edit opens $EDITOR; your save comes back ${GLYPH.sep} Stay here writes nothing`, "Stay here writes nothing"];
		const consequence = said.find((words) => visibleWidth(words) <= inner) ?? wordCut(said.at(-1) ?? "", inner);
		const buttons = [
			...islandButtons(theme, preparing ? PREPARING_CHOICES : CHOICES, "info", [], inner).rows,
			theme.fg("decisionConsequence", consequence),
		];
		if (preparing) {
			const stamp = now();
			const lead = `${activityCue(stamp)} ${formatWaitClock(stamp - openedAt)} ${GLYPH.sep} `;
			const phase = ((stamp - openedAt) % MOTION_FLOW_MS) / MOTION_FLOW_MS;
			const wordsRoom = Math.max(1, inner - visibleWidth(lead));
			const words = wordCut(PREPARATION_WORDS[stage], wordsRoom);
			const paintedWords = continuousMotionAllowed()
				? paintBrandShimmer(theme, words, phase, "fieldValue")
				: theme.fg("activity", words);
			const status = `${theme.fg("activity", lead)}${paintedWords}`;
			const facts = [goal, ...(route === null ? [] : [theme.fg("annotation", wordCut(`asking ${route}`, inner))])];
			const room = budget - 1;
			window.buttonsShown = room >= buttons.length;
			if (rows > 0 && rows <= 2) return [status];
			const face = [
				status,
				...facts.slice(0, window.buttonsShown ? room - buttons.length : room),
				...(window.buttonsShown ? buttons : []),
			];
			return islandFrame(theme, face, island, null);
		}
		const epoch = skinEpoch();
		if (
			markdownMemo === null ||
			markdownMemo.text !== text ||
			markdownMemo.width !== inner ||
			markdownMemo.epoch !== epoch
		) {
			markdownMemo = {
				text,
				width: inner,
				epoch,
				lines: new Markdown(text, 0, 0, markdownTheme(theme))
					.render(inner)
					.map((line) => theme.base("decisionExplanation", line)),
			};
		}
		const verdict = [
			...islandVerdict(
				theme,
				theme.fg("heading", "Handoff opens a new seeded session and keeps this one."),
				"info",
				inner,
			),
			goal,
		];
		const face = islandFace(theme, { verdict, body: markdownMemo.lines, buttons }, inner, budget, window);
		return islandFrame(theme, face, island, null);
	});

	// Shared lazy motion clock drives the wait; stops immediately on document arrival or close (0 fps at rest).
	const clock = motionClockFor(tui);
	handoffPrepSeq += 1;
	const taskId = `handoff-prep:${handoffPrepSeq}`;
	let stopMotion: (() => void) | null = preparing
		? clock.start(taskId, {
				intervalMs:
					continuousMotionAllowed() && hasTruecolorMotionPalette(pancodeTheme())
						? continuousStepMs(MOTION_SHIMMER_STEP_MS)
						: 1_000,
				kind: "continuous",
				onTick: () => {
					if (!preparing || settled) return false;
					body.touch();
					return true;
				},
			})
		: null;
	const stopClock = (): void => {
		stopMotion?.();
		stopMotion = null;
	};

	const accept = (): void => {
		if (settled || !window.buttonsShown) return;
		settled = true;
		stopClock();
		options.onAccept(text);
	};
	const cancel = (): void => {
		if (settled) return;
		settled = true;
		stopClock();
		options.onCancel();
	};
	const scrollBy = (delta: number): void => {
		window.scroll = Math.max(0, Math.min(window.maxScroll, window.scroll + delta));
		body.touch();
		tui.requestRender();
	};

	const focus = new FocusBox(body, {
		x: 0,
		// Keys are matched by name, never by raw bytes: under the kitty keyboard
		// protocol Esc arrives as CSI 27 u, and a byte comparison against "\x1b"
		// left the overlay unanswerable. Everything unmatched is swallowed.
		onInput: (data: string): void => {
			if (settled || isKeyRelease(data)) return;
			if (preparing) {
				if (matchesKey(data, "escape")) cancel();
				return;
			}
			const jump = scrollJump(data, window.scroll, window.maxScroll);
			if (jump !== null) {
				scrollBy(jump - window.scroll);
				return;
			}
			if (matchesKey(data, "up")) {
				scrollBy(-1);
				return;
			}
			if (matchesKey(data, "down")) {
				scrollBy(1);
				return;
			}
			if (matchesKey(data, "enter")) {
				accept();
				return;
			}
			if (matchesKey(data, "escape")) {
				cancel();
				return;
			}
			if (matchesKey(data, "e") || matchesKey(data, "shift+e")) {
				const edited = options.onEdit(text);
				if (edited !== null) {
					text = edited;
					window.scroll = 0;
					window.buttonsShown = false;
					body.touch();
				}
				tui.requestRender(true);
			}
		},
	});

	const cancelPreparing = buildResponsiveHint([], { key: "Esc", verb: "cancel" });
	const cancelReview = buildResponsiveHint([{ key: GLYPH.upDown, verb: "scroll" }], {
		key: "Esc",
		verb: "stay here",
	});
	const handle = showPancodeOverlayFrame(tui, focus, {
		anchor: "center",
		width: handoffReviewOverlayWidth(options.columns),
		markerId: "handoff-review",
		adaptiveHeight: true,
		island: true,
		awaitingInput: () => !preparing,
		title: () => (preparing ? HANDOFF_PREPARING_OVERLAY_TITLE : HANDOFF_REVIEW_OVERLAY_TITLE),
		footerHint: (innerWidth) => (window.buttonsShown ? "" : (preparing ? cancelPreparing : cancelReview)(innerWidth)),
	});

	return {
		...handle,
		document: () => text,
		showDocument(document: string): void {
			if (settled) return;
			text = document;
			preparing = false;
			window.buttonsShown = false;
			stopClock();
			body.touch();
			tui.requestRender();
		},
		setPreparation(next: HandoffPreparationStage): void {
			stage = next;
			body.touch();
			tui.requestRender();
		},
		setRoute(next: string): void {
			route = next;
			body.touch();
			tui.requestRender();
		},
		hide(): void {
			cancel();
			handle.hide();
		},
	};
}
