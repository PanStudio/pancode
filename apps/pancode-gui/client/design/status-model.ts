// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { SURFACE_MARKS } from "../../../../src/core/views/surface-state.js";

/**
 * The semantic status ramp. The truthfulness contract needs measured,
 * estimated, reported, replayed, unavailable, failed, stopped, skipped and
 * running to stay distinguishable *without colour*, so every mark renders a
 * glyph and a word; the tone is supplementary and never carries the meaning
 * alone. `unverified` is additionally dashed, which is what makes "missing
 * evidence is not success" survive a greyscale screenshot.
 */
export type StatusTone = "neutral" | "running" | "success" | "warn" | "fail" | "unverified";

/** Static marks follow the terminal. Queued and canceled share the neutral tone but carry their own shapes. */
export const STATUS_GLYPHS = {
	neutral: "·",
	running: SURFACE_MARKS.working,
	success: SURFACE_MARKS.done,
	warn: SURFACE_MARKS.waiting,
	fail: SURFACE_MARKS.failed,
	unverified: "◌",
	queued: "◌",
	canceled: "⊘",
} as const satisfies Record<StatusTone | "queued" | "canceled", string>;

/** Maps the protocol's outcome vocabulary onto the six tones so callers do not each invent one. */
export function toneForOutcome(outcome: string | null | undefined): StatusTone {
	switch (outcome) {
		case "running":
		case "working":
		case "streaming":
		case "in_progress":
			return "running";
		case "completed":
		case "done":
		case "success":
		case "healthy":
		case "verified":
			return "success";
		case "waiting":
		case "pending":
		case "estimated":
		case "degraded":
		case "truncated":
			return "warn";
		case "failed":
		case "error":
			return "fail";
		// Stopping is not failing: nothing broke, so a stop reads as a neutral report.
		case "cancelled":
		case "stopped":
			return "neutral";
		case "unavailable":
		case "unverified":
		case null:
		case undefined:
			return "unverified";
		default:
			return "neutral";
	}
}
