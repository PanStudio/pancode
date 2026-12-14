// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GLYPH, SURFACE_GLYPH } from "../../core/glyphs.js";
import { asciiOnly, motionEnabled } from "../../core/terminal-preferences.js";
import type { SurfaceState } from "../../core/views/surface-state.js";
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

/** What a goal or run row's lead says: one still cell, so the rail never asks the ticker for frames. */
export type RailMark = SurfaceState | "parked" | "archived";

const HOLLOW = { glyph: SURFACE_GLYPH.idle, tone: "annotation" } as const;

/** One cell and the role that inks it: idle and parked share the hollow mark. */
export const RAIL_MARKS: Readonly<Record<RailMark, { readonly glyph: string; readonly tone: PancodeToken }>> = {
	working: { glyph: SURFACE_GLYPH.working, tone: "accent" },
	waiting: { glyph: SURFACE_GLYPH.waiting, tone: "warning" },
	idle: HOLLOW,
	parked: HOLLOW,
	done: { glyph: SURFACE_GLYPH.done, tone: "success" },
	failed: { glyph: SURFACE_GLYPH.failed, tone: "error" },
	archived: { glyph: GLYPH.dot, tone: "annotation" },
};

/** The side rail's controls and FOLDERS marks, one cell each but the ASCII link forms. */
export const RAIL_GLYPH = asciiOnly()
	? { expand: ">", collapse: "<", closed: ">", open: "v", link: "->", branch: "git:", to: "=" }
	: { expand: "»", collapse: "«", closed: "▸", open: "▾", link: "↗", branch: "⎇", to: "→" };
