// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** First-run and `/tour` walkthrough built on `PancodeOverlayFrame` and `MouseRegion`. */

import { terminalHost } from "../core/terminal-host.js";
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
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../engine/tui.js";
import { appendNotice, type CommandOutputSink } from "./command-output.js";
import { dockCanvasRows } from "./dock.js";
import { PancodeOverlayFrame } from "./overlay-frame.js";
import { railBand } from "./sidebar-popup.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";

const STARTER_PROMPT = "Show me around PanCode";
const ACCESSIBLE_NOTICE =
	'First time in PanCode? Run /tour for a text overview, or ask Panos: "Show me around PanCode".';

type Anchor = NonNullable<OverlayOptions["anchor"]>;
type Action = "back" | "next" | "skip" | "prompt";
type StepRow = readonly [title: string, anchor: Anchor, body: string, pantermOnly?: true];

const STEPS: readonly StepRow[] = [
	[
		"Meet Panos",
		"bottom-center",
		"Panos is your coding agent in PanCode. Type a task, question, or @file path in the composer and press Enter. Use / for commands and ! for shell.",
	],
	[
		"The side rail",
		"top-left",
		"The left rail switches between HOME (projects, sessions, open a folder), THREADS, and FOLDERS. Click the rail or press Alt+H; right-click any row for actions.",
		true,
	],
	[
		"Projects and tabs",
		"top-left",
		"Picking a project or session in HOME opens it in a new PanTerm tab while this Home tab stays open. Switch back here any time to open another folder.",
		true,
	],
	[
		"Models and routes",
		"bottom-right",
		"The footer shows the active model and connection. Run /routes to assign models per role, /model to switch now, or /config for connections and settings.",
	],
	[
		"Approvals and autonomy",
		"bottom-center",
		"Approval cards open above the composer for commands or edits outside rules. Press Enter to allow, Esc to deny, or type to steer; use /autonomy to change mode.",
	],
	[
		"Where to go next",
		"bottom-center",
		"Run /help for commands, /hub for skills and plugins, /attach to connect another terminal, or /tour to replay.",
	],
];

function chip(label: string, state: "disabled" | "active" | "primary" | "default" = "default"): string {
	const theme = pancodeTheme();
	const text = `[ ${label} ]`;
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
	const steps = terminalHost().panterm !== null ? STEPS : STEPS.filter((row) => row[3] !== true);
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
		const bottom = Math.min(Math.max(5, rows - dockCanvasRows(tui) - 2), Math.max(0, rows - top - 7));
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
				const btn = chip(
					truncateToWidth(`Enter  ${STARTER_PROMPT}`, Math.max(10, width - 4), GLYPH.ellipsis, false),
					hovered === "prompt" ? "active" : "primary",
				);
				nextHits.push(["prompt", lines.length + 1, 2, 2 + visibleWidth(btn)]);
				lines.push(btn);
			}
			lines.push("");
			const y = lines.length + 1;
			const back = chip(`${GLYPH.left} Back`, index === 0 ? "disabled" : hovered === "back" ? "active" : "default");
			const next = isLast ? "" : chip(`Next ${GLYPH.right}`, hovered === "next" ? "active" : "primary");
			const skip = chip("Esc Skip", hovered === "skip" ? "active" : "default");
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
