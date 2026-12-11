// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** First-run and `/tour` walkthrough built on `PancodeOverlayFrame` and `MouseRegion`. */

import { asciiOnly } from "../core/terminal-preferences.js";
import { markWelcomeSeen } from "../core/welcome-seen.js";
import {
	type Component,
	isKeyRelease,
	MouseRegion,
	matchesKey,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "../engine/tui.js";
import { isPantermControlAvailable } from "../lib/panterm/control.js";
import { appendNotice, type CommandOutputSink } from "./command-output.js";
import { dockCanvasRows } from "./dock.js";
import { PancodeOverlayFrame } from "./overlay-frame.js";
import { railBand } from "./sidebar-popup.js";
import { isSidebarRailEligible } from "./sidebar-rail.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";

const STARTER_PROMPT = "Show me around PanCode";
const ACCESSIBLE_NOTICE =
	'First time in PanCode? Run /tour for a text overview, or ask Panos: "Show me around PanCode".';

type Anchor = NonNullable<OverlayOptions["anchor"]>;
type Action = "back" | "next" | "skip" | "prompt";
type StepRow = readonly [title: string, anchor: Anchor, body: string, gate?: "rail" | "tabs"];

const STEPS: readonly StepRow[] = [
	[
		"Meet Panos",
		"bottom-center",
		"Panos is your coding agent in PanCode. Type a task or @file and press Enter. Use / for commands, ! for shell.",
	],
	[
		"The side rail",
		"top-left",
		"Left rail: HOME (projects, sessions, open folder), THREADS, and FOLDERS. Click or Alt+H; right-click rows.",
		"rail",
	],
	[
		"Projects and tabs",
		"top-left",
		"Pick a project or session in HOME to open a new tab in the PanCode window while this Home tab stays open for switching folders.",
		"tabs",
	],
	[
		"Models and routes",
		"bottom-right",
		"The footer shows your active model and connection. Use /routes for roles, /model to switch, /config for settings.",
	],
	[
		"Approvals",
		"bottom-center",
		"Press Enter to allow or Esc to deny. Type to steer. Set autonomy in /settings safety.",
	],
	[
		"Where to go next",
		"bottom-center",
		"Run /help for commands, /hub for skills and plugins, /attach to connect another terminal, or /tour to replay.",
	],
];

function chip(label: string, state: "disabled" | "active" | "primary" | "default", compact = false): string {
	const theme = pancodeTheme();
	const text = compact ? `[${label}]` : `[ ${label} ]`;
	if (state === "disabled") return theme.fg("annotation", text);
	if (state === "active") return railBand(theme.style("selectedOption", text, { bold: true }), visibleWidth(text));
	return state === "primary" ? theme.style("accent", text, { bold: true }) : theme.fg("body", text);
}

/** Mark the tour seen and open the anchored overlay, or emit text in screen-reader/ASCII mode. */
export function launchOnboardingTour(
	tui: TUI,
	options: {
		readonly firstRun: boolean;
		readonly noticeSink: CommandOutputSink;
		readonly getRailWidth?: () => number;
		readonly onClose: () => void;
		readonly onSubmitPrompt: (prompt: string) => void;
	},
): OverlayHandle | null {
	markWelcomeSeen();
	const hasRail = isSidebarRailEligible(tui.mode);
	const steps = STEPS.filter(([, , , gate]) => !gate || (hasRail && (gate === "rail" || isPantermControlAvailable())));
	if (asciiOnly() || process.env.PANCODE_SCREEN_READER === "1") {
		const overview = `${steps.map(([title, , body], i) => `${i + 1}. ${title}: ${body}`).join("\n")}\nTry asking Panos: "${STARTER_PROMPT}".`;
		appendNotice("info", options.firstRun ? ACCESSIBLE_NOTICE : overview, options.noticeSink);
		tui.requestRender();
		return null;
	}

	let index = 0;
	let hovered: Action | null = null;
	let hits: Array<readonly [Action, number, number, number]> = [];
	let closed = false;
	const step = (): StepRow => steps[index] ?? (steps[0] as StepRow);

	const layout = () => {
		const [rows, cols, top] = [
			Math.max(12, tui.terminal.rows),
			Math.max(24, tui.terminal.columns),
			tui.mode === "fullscreen" ? 1 : 0,
		];
		// On short terminals let the tour cover the composer before the frame drops its controls.
		const tourRows = cols < 32 ? 14 : cols < 44 ? 10 : 8;
		const bottom = Math.min(Math.max(5, rows - dockCanvasRows(tui) - 3), Math.max(0, rows - top - tourRows));
		const rail = options.getRailWidth?.() ?? 0;
		const left = Math.min(rail > 0 ? rail + 1 : 2, Math.max(1, cols - 32));
		return { top, bottom, left, maxHeight: Math.max(6, rows - top - bottom) };
	};

	const act = (action: Action): void => {
		if (closed) return;
		if (action === "skip" || action === "prompt") {
			closed = true;
			options.onClose();
			if (action === "prompt") options.onSubmitPrompt(STARTER_PROMPT);
			return;
		}
		const next = Math.max(0, Math.min(steps.length - 1, index + (action === "next" ? 1 : -1)));
		if (next === index) return;
		index = next;
		hovered = null;
		hits = [];
		frame.invalidate();
		tui.requestRender();
	};

	const body: Component = {
		render(width: number): string[] {
			const lines = wrapTextWithAnsi(pancodeTheme().fg("body", step()[2]), width);
			const nextHits: typeof hits = [];
			const isLast = index === steps.length - 1;
			if (isLast) {
				const prompt = `Enter  ${STARTER_PROMPT}`;
				const split = visibleWidth(prompt) + 4 > width;
				if (split) lines.push(...wrapTextWithAnsi(pancodeTheme().fg("accent", STARTER_PROMPT), width));
				const btn = chip(split ? "Enter  Send" : prompt, hovered === "prompt" ? "active" : "primary", split);
				nextHits.push(["prompt", lines.length + 1, 2, 2 + visibleWidth(btn)]);
				lines.push(btn);
			} else {
				lines.push("");
			}
			const y = lines.length + 1;
			// Full chips take 35 cells with both gaps. Keep the keys and Skip together on a narrow row.
			const compact = width < 35;
			const back = chip(
				compact ? GLYPH.left : `${GLYPH.left} Back`,
				index === 0 ? "disabled" : hovered === "back" ? "active" : "default",
				compact,
			);
			const next = isLast
				? ""
				: chip(width < 24 ? GLYPH.right : `Next ${GLYPH.right}`, hovered === "next" ? "active" : "primary", compact);
			const skip = chip(width < 19 ? "Esc" : "Esc Skip", hovered === "skip" ? "active" : "default", compact);
			const [backW, nextW, skipW] = [visibleWidth(back), isLast ? 0 : visibleWidth(next), visibleWidth(skip)];
			if (index > 0) nextHits.push(["back", y, 2, 2 + backW]);
			if (!isLast) nextHits.push(["next", y, 4 + backW, 4 + backW + nextW]);
			const used = backW + (isLast ? 0 : 2 + nextW);
			const gap = Math.max(1, width - used - skipW);
			nextHits.push(["skip", y, 2 + used + gap, Math.min(width + 2, 2 + used + gap + skipW)]);
			lines.push(`${back}${isLast ? "" : `  ${next}`}${" ".repeat(gap)}${skip}`);
			hits = nextHits;
			return lines;
		},
		invalidate() {},
	};

	const frame = new PancodeOverlayFrame(
		body,
		() => `${step()[0]} (${index + 1}/${steps.length})`,
		undefined,
		0,
		"left",
		"accent",
	);

	const overlay = Object.assign(
		new MouseRegion(frame, (event) => {
			if (closed) return undefined;
			const hit = hits.find(([, y, startX, endX]) => y === event.y && event.x >= startX && event.x < endX);
			if (event.type === "move") {
				if ((hit?.[0] ?? null) === hovered) return { handled: true, render: false };
				hovered = hit?.[0] ?? null;
				frame.invalidate();
				return { handled: true, render: true };
			}
			if (event.type === "press" && event.button === "left" && hit) {
				act(hit[0]);
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}),
		{
			keyboardScope: "browse" as const,
			hasPendingInput: false as const,
			handleInput(data: string): void {
				if (closed || isKeyRelease(data)) return;
				if (matchesKey(data, "escape")) act("skip");
				else if (matchesKey(data, "left") || matchesKey(data, "backspace")) act("back");
				else if (matchesKey(data, "right")) act("next");
				else if (matchesKey(data, "enter")) act(index < steps.length - 1 ? "next" : "prompt");
			},
		},
	);

	return tui.showOverlay(overlay, {
		width: 62,
		minWidth: 30,
		visible: () => {
			frame.setRowBudget(layout().maxHeight);
			return true;
		},
		get maxHeight() {
			return layout().maxHeight;
		},
		get anchor() {
			return step()[1];
		},
		get margin() {
			const { top, bottom, left } = layout();
			return { top, right: 2, bottom, left };
		},
	});
}
