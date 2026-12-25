// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The yolo mode label and the autonomous window as text, shared by the terminal footer and the ACP readouts.
 * Each surface passes its own separator glyph and resume hint and applies its own colour to the tone.
 */

import { formatCount } from "../../core/format-time.js";
import type { AutonomyStatus } from "./autonomy-window.js";

export interface AutonomyModeReadout {
	/** What contains yolo, for a place that already says YOLO; empty while nobody knows. */
	word: string;
	text: string;
	tone: "warning" | "error";
}

interface AutonomyWindowReadout {
	text: string;
	tone: "neutral" | "warning";
	halted: boolean;
}

/**
 * What contains yolo, as every surface writes it: only the opt-out shouts, and with no OS sandbox backend only the
 * judge and the floor are left, so it says so (ob-yolo D9). Empty while `osSandbox` is unknown: a surface that cannot
 * tell says plain YOLO, never a containment nobody checked.
 */
export function confinementWord(
	confinement: string | undefined,
	osSandbox: boolean | undefined,
	narrow = true,
): string {
	if (confinement === "unconfined") return "UNCONFINED";
	if (osSandbox === undefined) return "";
	if (osSandbox) return "contained";
	return narrow ? "no sandbox" : "contained (no OS sandbox)";
}

/** Contained yolo is the warning tone; the unconfined opt-out is the error tone (ob-yolo D9). */
export function autonomyModeReadout(input: {
	confinement: string | undefined;
	osSandbox: boolean | undefined;
	narrow: boolean;
	dot: string;
}): AutonomyModeReadout {
	const word = confinementWord(input.confinement, input.osSandbox, input.narrow);
	return {
		word,
		text: word === "" ? "YOLO" : `YOLO ${input.dot} ${word}`,
		tone: input.confinement === "unconfined" ? "error" : "warning",
	};
}

/** The yolo mode as the terminal says it on its rails, its deck and its thread chip; null below yolo. */
export function yoloModeReadout(
	session: { autonomy?: string; yoloConfinement?: string; osSandbox?: boolean },
	dot: string,
): AutonomyModeReadout | null {
	if (session.autonomy !== "yolo") return null;
	return autonomyModeReadout({
		confinement: session.yoloConfinement,
		osSandbox: session.osSandbox,
		narrow: true,
		dot,
	});
}

/**
 * The autonomous window: `turn 12/73 · 412/600 calls · 38/120 min · 1.9M/5.0M tok`, the running turn against its
 * per-turn tool budget first, the nearest alone when narrow, and the way back once it has paused. Null when no cap
 * applies.
 */
export function autonomyWindowReadout(
	status: AutonomyStatus,
	options: { narrow: boolean; dot: string; resumeHint: string },
): AutonomyWindowReadout | null {
	const { dot, narrow } = options;
	if (status.halted !== null) {
		return { text: narrow ? "YOLO paused" : `YOLO paused ${dot} ${options.resumeHint}`, tone: "warning", halted: true };
	}
	const { caps, usage } = status;
	const minutes = Math.floor(usage.activeMs / 60_000);
	const windowMeters = [
		{ used: usage.toolCalls, cap: caps.toolCalls, text: `${usage.toolCalls}/${caps.toolCalls} calls` },
		{ used: minutes, cap: caps.minutes, text: `${minutes}/${caps.minutes} min` },
		{
			used: usage.tokens,
			cap: caps.tokens,
			text: `${formatCount(usage.tokens)}/${formatCount(caps.tokens)} tok`,
		},
	].filter((meter) => meter.cap > 0);
	if (windowMeters.length === 0) return null;
	// The per-turn budget rides beside an active window only: a turn crossing it ends early even with calls to spare.
	const turn = status.turn;
	const meters =
		turn !== undefined && turn.budget > 0
			? [{ used: turn.toolCalls, cap: turn.budget, text: `turn ${turn.toolCalls}/${turn.budget}` }, ...windowMeters]
			: windowMeters;
	const nearest = meters.reduce((best, meter) => (meter.used / meter.cap > best.used / best.cap ? meter : best));
	const shown = narrow ? [nearest] : meters;
	return {
		text: shown.map((meter) => meter.text).join(` ${dot} `),
		tone: nearest.used / nearest.cap >= 0.8 ? "warning" : "neutral",
		halted: false,
	};
}
