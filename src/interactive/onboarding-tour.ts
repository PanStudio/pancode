// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * First-run and `/tour` interactive walkthrough.
 *
 * Renders a small anchored card per step with Next, Back and Skip controls by both mouse and keys,
 * skips PanTerm-only steps in plain terminals, and ends with an explicit starter prompt offer.
 */

import { terminalHost } from "../core/terminal-host.js";
import { asciiOnly } from "../core/terminal-preferences.js";
import {
	type Component,
	isKeyRelease,
	MouseRegion,
	matchesKey,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../engine/tui.js";
import { railBand } from "./sidebar-popup.js";
import { GLYPH, padAnsi, pancodeTheme } from "./theme/index.js";

/** Starter prompt offered on the final step; sent only on explicit click or Enter. */
const TOUR_STARTER_PROMPT = "Show me around PanCode";

/** One-line first-boot notice shown in screen-reader or ASCII-only mode instead of the card tour. */
export const TOUR_ACCESSIBLE_NOTICE =
	'First time in PanCode? Run /tour for a text overview, or ask Panos: "Show me around PanCode".';

export type TourAnchorKind = "composer" | "rail" | "tabs" | "footer-route" | "center" | "composer-final";

export type TourButtonAction = "back" | "next" | "skip" | "prompt";

export interface TourStep {
	readonly id: string;
	readonly title: string;
	readonly body: readonly string[];
	readonly anchor: TourAnchorKind;
	readonly pantermOnly?: true;
	readonly action?: {
		readonly label: string;
		readonly prompt: string;
	};
}

/** Data-driven tour steps in presentation order. */
const TOUR_STEPS: readonly TourStep[] = [
	{
		id: "panos",
		title: "Meet Panos",
		anchor: "composer",
		body: [
			"Panos is your coding agent in PanCode. Type a task, question, or @file path in the composer and press Enter.",
			"Use / for built-in commands and ! to run a shell command directly.",
		],
	},
	{
		id: "rail",
		title: "The side rail",
		anchor: "rail",
		pantermOnly: true,
		body: [
			"The left rail switches between HOME (projects, sessions, open a folder), THREADS, and FOLDERS.",
			"Click the rail or press Alt+H to open or close it, and right-click any row for its menu.",
		],
	},
	{
		id: "tabs",
		title: "Projects and tabs",
		anchor: "tabs",
		pantermOnly: true,
		body: [
			"Picking a project or session from HOME opens it in a new PanTerm tab while this Home tab stays open.",
			"Switch back to the Home tab any time to open another folder or jump between threads.",
		],
	},
	{
		id: "routes",
		title: "Models and routes",
		anchor: "footer-route",
		body: [
			"The footer shows the active model and connection. Run /routes to assign models per role or /model to switch now.",
			"Run /config to edit connections, providers, and interface settings.",
		],
	},
	{
		id: "approvals",
		title: "Approvals and autonomy",
		anchor: "center",
		body: [
			"When Panos asks to run a shell command or edit outside rules, an approval card opens above the composer.",
			"Press Enter to allow, Esc to deny, or type a note to steer. Run /autonomy or /config to change autonomy.",
		],
	},
	{
		id: "next",
		title: "Where to go next",
		anchor: "composer-final",
		body: [
			"Run /help for commands and keys, /hub for skills and plugins, and /attach to connect another terminal.",
			"Replay this tour any time with /tour, or send the starter prompt below.",
		],
		action: {
			label: `Enter  ${TOUR_STARTER_PROMPT}`,
			prompt: TOUR_STARTER_PROMPT,
		},
	},
];

/** True when graphical tour cards must stay off (screen-reader or ASCII-only mode). */
export function isTourCardSuppressed(env: NodeJS.ProcessEnv = process.env): boolean {
	return asciiOnly(env) || env.PANCODE_SCREEN_READER === "1";
}

/** Filter steps for the current terminal host; non-PanTerm hosts omit rail and tab steps. */
function tourStepsForHost(inPanTerm: boolean): readonly TourStep[] {
	return inPanTerm ? TOUR_STEPS : TOUR_STEPS.filter((step) => step.pantermOnly !== true);
}

/** Concise plain-text summary for explicit `/tour` runs in screen-reader or ASCII-only mode. */
export function tourPlainTextOverview(inPanTerm: boolean): string {
	const steps = tourStepsForHost(inPanTerm);
	const lines = steps.map((step, index) => `${index + 1}. ${step.title}: ${step.body.join(" ")}`);
	return `${lines.join("\n")}\nTry asking Panos: "${TOUR_STARTER_PROMPT}".`;
}

export interface TourAnchorState {
	readonly termCols: number;
	readonly termRows: number;
	readonly railWidth: number;
	readonly railExpanded: boolean;
}

/** Compute overlay positioning options for one step from live terminal and rail geometry. */
function overlayOptionsForTourStep(step: TourStep, anchor: TourAnchorState): OverlayOptions {
	const cols = Math.max(24, anchor.termCols);
	const rows = Math.max(12, anchor.termRows);
	const width = Math.min(58, Math.max(30, cols - 4));
	const leftClear = Math.max(2, anchor.railWidth > 0 ? anchor.railWidth + 2 : 2);
	const maxHeight = Math.max(8, rows - 2);
	switch (step.anchor) {
		case "composer":
		case "composer-final":
			return {
				width,
				maxHeight,
				anchor: "bottom-center",
				margin: {
					top: 1,
					right: 2,
					bottom: Math.min(7, Math.max(2, Math.floor(rows / 4))),
					left: leftClear,
				},
			};
		case "rail":
			return {
				width,
				maxHeight,
				row: Math.min(3, Math.max(1, rows - 10)),
				col: Math.min(Math.max(1, anchor.railWidth + 1), Math.max(1, cols - width - 1)),
				margin: { top: 1, right: 2, bottom: 2, left: 1 },
			};
		case "tabs":
			return {
				width,
				maxHeight,
				row: 1,
				col: Math.min(Math.max(1, anchor.railWidth + 1), Math.max(1, cols - width - 1)),
				margin: { top: 1, right: 2, bottom: 2, left: 1 },
			};
		case "footer-route":
			return {
				width,
				maxHeight,
				anchor: "bottom-right",
				margin: {
					top: 1,
					right: 2,
					bottom: Math.min(3, Math.max(1, Math.floor(rows / 6))),
					left: leftClear,
				},
			};
		case "center":
			return {
				width,
				maxHeight,
				anchor: "center",
				margin: { top: 1, right: 2, bottom: 2, left: leftClear },
			};
	}
}

interface ButtonHit {
	readonly action: TourButtonAction;
	readonly y: number;
	readonly startX: number;
	readonly endX: number;
}

const SGR_POINTER = new RegExp(`^${String.fromCharCode(27)}\\[<(\\d+);(\\d+);(\\d+)([Mm])$`);

function buttonChip(
	label: string,
	options: { readonly active?: boolean; readonly disabled?: boolean; readonly primary?: boolean } = {},
): string {
	const theme = pancodeTheme();
	const text = ` ${label} `;
	if (options.disabled) return theme.fg("annotation", `[${text}]`);
	if (options.active)
		return railBand(theme.style("selectedOption", `[${text}]`, { bold: true }), visibleWidth(`[${text}]`));
	if (options.primary) return theme.style("accent", `[${text}]`, { bold: true });
	return theme.fg("body", `[${text}]`);
}

function pointerMarkFor(anchor: TourAnchorKind, fullscreen: boolean): "top" | "bottom" | "left" | "none" {
	if (!fullscreen) return "none";
	switch (anchor) {
		case "tabs":
			return "top";
		case "rail":
			return "left";
		case "composer":
		case "composer-final":
		case "footer-route":
			return "bottom";
		case "center":
			return "none";
	}
}

export interface TourOverlayOptions {
	readonly inPanTerm?: boolean;
	readonly fullscreen?: boolean;
	readonly getRailState?: () => { readonly renderedWidth: number; readonly isExpanded: boolean } | null;
	readonly onClose: () => void;
	readonly onSubmitPrompt: (prompt: string) => void;
	readonly onHandleChange?: (handle: OverlayHandle | null) => void;
}

export interface TourOverlayController {
	readonly handle: OverlayHandle | null;
	readonly stepCount: number;
	currentIndex(): number;
	/** Allow SGR pointer reports aimed at the tour card through `application-controller`. */
	acceptsPointer(data: string): boolean;
	dispose(): void;
}

type TourTui = Pick<TUI, "showOverlay" | "requestRender"> & {
	terminal: Pick<TUI["terminal"], "columns" | "rows">;
};

/** Open the anchored onboarding tour overlay and return its live controller. */
export function openTourOverlay(tui: TourTui, options: TourOverlayOptions): TourOverlayController {
	const inPanTerm = options.inPanTerm ?? terminalHost().panterm !== null;
	const fullscreen = options.fullscreen ?? true;
	const steps = tourStepsForHost(inPanTerm);
	let index = 0;
	let hovered: TourButtonAction | null = null;
	let hits: ButtonHit[] = [];
	let handle: OverlayHandle | null = null;
	let closed = false;
	let pointerCaptured = false;

	const currentStep = (): TourStep => {
		const step = steps[index] ?? steps[0];
		if (step === undefined) throw new Error("onboarding tour has no steps");
		return step;
	};

	const close = (): void => {
		if (closed) return;
		closed = true;
		pointerCaptured = false;
		const current = handle;
		handle = null;
		options.onHandleChange?.(null);
		current?.hide();
		options.onClose();
	};

	const submitPrompt = (): void => {
		const prompt = currentStep().action?.prompt;
		if (!prompt) return;
		close();
		options.onSubmitPrompt(prompt);
	};

	const moveTo = (nextIndex: number): void => {
		if (closed) return;
		const clamped = Math.max(0, Math.min(steps.length - 1, nextIndex));
		if (clamped === index) return;
		index = clamped;
		hovered = null;
		hits = [];
		mountCurrentStep();
	};

	const runAction = (action: TourButtonAction): void => {
		switch (action) {
			case "back":
				if (index > 0) moveTo(index - 1);
				return;
			case "next":
				if (index < steps.length - 1) moveTo(index + 1);
				return;
			case "skip":
				close();
				return;
			case "prompt":
				submitPrompt();
				return;
		}
	};

	const handleKey = (data: string): void => {
		if (closed || isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			close();
			return;
		}
		if (matchesKey(data, "left") || matchesKey(data, "backspace")) {
			if (index > 0) moveTo(index - 1);
			return;
		}
		if (matchesKey(data, "right")) {
			if (index < steps.length - 1) moveTo(index + 1);
			return;
		}
		if (matchesKey(data, "enter")) {
			if (index < steps.length - 1) moveTo(index + 1);
			else if (currentStep().action) submitPrompt();
			else close();
		}
	};

	const hitAt = (x: number, y: number): ButtonHit | undefined =>
		hits.find((hit) => hit.y === y && x >= hit.startX && x < hit.endX);

	const handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
		if (closed) return undefined;
		const hit = hitAt(event.x, event.y);
		if (event.type === "move") {
			const nextHover = hit?.action ?? null;
			if (nextHover === hovered) return { handled: true, render: false };
			hovered = nextHover;
			return { handled: true, render: true };
		}
		if (event.type === "release" || event.type === "click") return { handled: true, render: false };
		if (event.type !== "press") return { handled: true, render: false };
		if (event.button === "left" && hit) {
			runAction(hit.action);
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	};

	const card: Component & { keyboardScope: "browse"; hasPendingInput: false } = {
		keyboardScope: "browse",
		hasPendingInput: false,
		render(width: number): readonly string[] {
			const theme = pancodeTheme();
			const step = currentStep();
			const safeWidth = Math.max(24, width);
			const inner = safeWidth - 2;
			const contentWidth = Math.max(10, inner - 2);
			const edge = (text: string): string => theme.fg("accent", text);
			const mark = pointerMarkFor(step.anchor, fullscreen);
			const nextHits: ButtonHit[] = [];

			// Top border: title left, step counter right, optional upward pointer on tabs step.
			const counter = `${index + 1} / ${steps.length}`;
			const titleText = truncateToWidth(step.title, Math.max(6, inner - counter.length - 6), GLYPH.ellipsis, false);
			const titlePart = ` ${theme.style("heading", titleText, { bold: true })} `;
			const counterPart = ` ${theme.fg("annotation", counter)} `;
			const leadRule = mark === "top" ? `${GLYPH.rule}${GLYPH.up}${GLYPH.rule}` : GLYPH.rule;
			const fillLen = Math.max(
				1,
				inner - visibleWidth(leadRule) - visibleWidth(titlePart) - visibleWidth(counterPart) - 1,
			);
			const topBorder = `${edge(`${GLYPH.roundTopLeft}${leadRule}`)}${titlePart}${edge(GLYPH.rule.repeat(fillLen))}${counterPart}${edge(`${GLYPH.rule}${GLYPH.roundTopRight}`)}`;

			const lines: string[] = [topBorder];
			const pushBodyRow = (content: string, leftMark = false): void => {
				const leftEdge = leftMark ? edge(GLYPH.left) : edge(GLYPH.rail);
				const body = padAnsi(` ${truncateToWidth(content, contentWidth, GLYPH.ellipsis, false)} `, inner);
				lines.push(`${leftEdge}${body}${edge(GLYPH.rail)}`);
			};

			pushBodyRow("");
			let leftMarkPlaced = false;
			for (let p = 0; p < step.body.length; p++) {
				const paragraph = step.body[p] ?? "";
				const wrapped = wrapTextWithAnsi(theme.fg("body", paragraph), contentWidth);
				for (const row of wrapped) {
					const useLeftMark = mark === "left" && !leftMarkPlaced;
					if (useLeftMark) leftMarkPlaced = true;
					pushBodyRow(row, useLeftMark);
				}
				if (p < step.body.length - 1) pushBodyRow("");
			}
			pushBodyRow("");

			// Optional explicit starter prompt button on the final step.
			if (step.action) {
				const rowY = lines.length;
				const label = truncateToWidth(step.action.label, Math.max(10, contentWidth - 4), GLYPH.ellipsis, false);
				const chip = buttonChip(label, { active: hovered === "prompt", primary: true });
				const chipWidth = visibleWidth(chip);
				nextHits.push({ action: "prompt", y: rowY, startX: 2, endX: 2 + chipWidth });
				pushBodyRow(chip);
				pushBodyRow("");
			}

			// Footer control bar: Back, Next (on non-final steps), and Skip right-aligned.
			const controlY = lines.length;
			const backDisabled = index === 0;
			const backLabel = `${GLYPH.left} Back`;
			const backChip = buttonChip(backLabel, { disabled: backDisabled, active: !backDisabled && hovered === "back" });
			const backWidth = visibleWidth(backChip);

			const isLast = index === steps.length - 1;
			const nextLabel = `Next ${GLYPH.right}`;
			const nextChip = isLast ? "" : buttonChip(nextLabel, { active: hovered === "next", primary: true });
			const nextWidth = isLast ? 0 : visibleWidth(nextChip);

			const skipLabel = "Esc Skip";
			const skipChip = buttonChip(skipLabel, { active: hovered === "skip" });
			const skipWidth = visibleWidth(skipChip);

			let cursorX = 2; // 1 for left border + 1 for left padding
			if (!backDisabled) {
				nextHits.push({ action: "back", y: controlY, startX: cursorX, endX: cursorX + backWidth });
			}
			let controlLine = backChip;
			cursorX += backWidth;

			if (!isLast) {
				controlLine += "  ";
				cursorX += 2;
				nextHits.push({ action: "next", y: controlY, startX: cursorX, endX: cursorX + nextWidth });
				controlLine += nextChip;
				cursorX += nextWidth;
			}

			const usedLeft = cursorX - 2;
			const gapToSkip = Math.max(1, contentWidth - usedLeft - skipWidth);
			if (usedLeft + gapToSkip + skipWidth <= contentWidth) {
				controlLine += " ".repeat(gapToSkip);
				const skipStart = 2 + usedLeft + gapToSkip;
				nextHits.push({ action: "skip", y: controlY, startX: skipStart, endX: skipStart + skipWidth });
				controlLine += skipChip;
			} else {
				const skipStart = 2 + usedLeft + 1;
				nextHits.push({
					action: "skip",
					y: controlY,
					startX: skipStart,
					endX: Math.min(safeWidth - 1, skipStart + skipWidth),
				});
				controlLine += ` ${skipChip}`;
			}
			pushBodyRow(controlLine);

			// Bottom border with optional downward pointer toward composer or footer route.
			const bottomFill =
				mark === "bottom" && inner >= 5
					? `${GLYPH.rule.repeat(Math.floor((inner - 1) / 2))}${GLYPH.down}${GLYPH.rule.repeat(inner - 1 - Math.floor((inner - 1) / 2))}`
					: GLYPH.rule.repeat(inner);
			lines.push(edge(`${GLYPH.roundBottomLeft}${bottomFill}${GLYPH.roundBottomRight}`));

			hits = nextHits;
			return lines;
		},
		handleInput: handleKey,
		invalidate() {},
	};

	const region = new MouseRegion(card, handleMouse);
	// Delegate focus/keyboard metadata and input through MouseRegion so pi-tui routes keys and mouse together.
	const overlayComponent: Component & { keyboardScope: "browse"; hasPendingInput: false } = {
		keyboardScope: "browse",
		hasPendingInput: false,
		render: (width) => region.render(width),
		handleInput: (data) => card.handleInput?.(data),
		handleMouse: (event) => region.handleMouse(event),
		invalidate: () => region.invalidate(),
	};

	const mountCurrentStep = (): void => {
		const railState = options.getRailState?.();
		const overlayOptions = overlayOptionsForTourStep(currentStep(), {
			termCols: tui.terminal.columns,
			termRows: tui.terminal.rows,
			railWidth: railState?.renderedWidth ?? 0,
			railExpanded: railState?.isExpanded ?? false,
		});
		const previous = handle;
		previous?.hide();
		handle = tui.showOverlay(overlayComponent, overlayOptions);
		options.onHandleChange?.(handle);
		tui.requestRender();
	};

	mountCurrentStep();

	return {
		get handle(): OverlayHandle | null {
			return handle;
		},
		stepCount: steps.length,
		currentIndex: () => index,
		acceptsPointer(data: string): boolean {
			if (closed || handle === null) return false;
			const match = SGR_POINTER.exec(data);
			if (!match) return false;
			const button = Number(match[1]);
			const col = Number(match[2]) - 1;
			const row = Number(match[3]) - 1;
			const release = match[4] === "m";
			const motion = (button & 32) !== 0;
			const bounds = handle.getBounds();
			const inside =
				bounds !== undefined &&
				col >= bounds.col &&
				col < bounds.col + bounds.width &&
				row >= bounds.row &&
				row < bounds.row + bounds.height;
			if (release) {
				const wasCaptured = pointerCaptured;
				pointerCaptured = false;
				return wasCaptured || inside;
			}
			if (motion) {
				if (!inside && hovered !== null) {
					hovered = null;
					tui.requestRender();
				}
				return inside || pointerCaptured;
			}
			if (inside) {
				pointerCaptured = true;
				return true;
			}
			return false;
		},
		dispose(): void {
			if (closed) return;
			closed = true;
			pointerCaptured = false;
			const current = handle;
			handle = null;
			options.onHandleChange?.(null);
			current?.hide();
		},
	};
}
