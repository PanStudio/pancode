// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GLYPH } from "../../core/glyphs.js";
import { asciiOnly, motionEnabled } from "../../core/terminal-preferences.js";
import type { PancodeToken } from "./tokens.js";

/** The chrome glyph table lives in core so the pane process shares it; the TUI keeps the spinner. */
export { GLYPH };

/** Clean non-stop-button assistant-message marker in the transcript gutter. */
export function assistantMarkerGlyph(): string {
	return asciiOnly() ? "*" : "✦";
}

const SPINNER_FRAMES = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"] as const;

/** How often the one live-activity spinner steps. */
export const ACTIVITY_STEP_MS = 480;

export function animationStep(nowMs: number): number {
	return Math.floor(nowMs / ACTIVITY_STEP_MS);
}

/** A steady mark unless the caller animates it; motion stays off when the terminal or the operator asks for none. */
export function spinnerFrame(tick: number, animate = false): string {
	if (!animate || !motionEnabled()) return GLYPH.running;
	const index = ((tick % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length;
	return SPINNER_FRAMES[index] ?? SPINNER_FRAMES[0];
}

/**
 * The lead of a rail whose model, tool or harness work is live. Motion says the work is moving, so it never marks a
 * wait on the operator: nothing moves there until they act, and that rail shows {@link GLYPH.phaseBlocked} instead.
 */
export function activityCue(nowMs: number, animate = true): string {
	return spinnerFrame(Math.floor(nowMs / ACTIVITY_STEP_MS), animate);
}

/** What a goal or run row's lead says: live work spins, the rest is a still state mark. */
export type RailMark = "live" | "needs" | "active" | "parked" | "settled" | "failed" | "archived";

const RAIL_MARKS: Readonly<Record<Exclude<RailMark, "live">, { readonly glyph: string; readonly tone: PancodeToken }>> =
	{
		needs: { glyph: GLYPH.warn, tone: "warning" },
		active: { glyph: GLYPH.running, tone: "activity" },
		parked: { glyph: GLYPH.phaseBlocked, tone: "annotation" },
		settled: { glyph: GLYPH.ok, tone: "success" },
		failed: { glyph: GLYPH.error, tone: "error" },
		archived: { glyph: GLYPH.dot, tone: "annotation" },
	};

/** One cell and the role that inks it; `live` takes the spinner frame for `nowMs`. */
export function railMark(mark: RailMark, nowMs: number): { readonly glyph: string; readonly tone: PancodeToken } {
	return mark === "live" ? { glyph: activityCue(nowMs), tone: "activity" } : RAIL_MARKS[mark];
}

/** The side rail's controls and FOLDERS marks, one cell each but the ASCII link forms. */
export const RAIL_GLYPH = asciiOnly()
	? { expand: ">", collapse: "<", closed: ">", open: "v", link: "->", branch: "git:", to: "=" }
	: { expand: "›", collapse: "‹", closed: "▸", open: "▾", link: "↗", branch: "⎇", to: "→" };
