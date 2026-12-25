// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RuleUnit } from "./pancode-editor-model.js";
import { GLYPH, type PancodeTheme, type PancodeToken, paintRailSweep, type RuleOptions, rule } from "./theme/index.js";

export interface EditorRailMotion {
	readonly fromTone: PancodeToken;
	/** 0..1 progress of the one-shot 220 ms OKLCH tone transition. */
	readonly toneProgress: number;
	/** 0..1 position of a single 260 ms arrival light pass, or null once settled. */
	readonly sweepPhase: number | null;
}

export interface EditorRailState {
	/** The yolo mode, painted at the rail's right; null below yolo. */
	yolo: RuleUnit | null;
	/** Decisions can draw attention to the rail without recoloring the draft. */
	tone?: PancodeToken;
	/** One-shot transition on discrete rail tone / decision arrival; absent at rest. */
	motion?: EditorRailMotion;
}

/** Presentation only. Rails stay static at rest and only play one-shot tone transitions on state boundaries. */
export function renderEditorRail(
	theme: PancodeTheme,
	width: number,
	options: RuleOptions,
	state: EditorRailState,
): string {
	const base: PancodeToken = state.tone ?? "composerRail";
	const motion = state.motion;
	const paint =
		motion !== undefined
			? (columns: number, offset: number): string =>
					paintRailSweep(theme, columns, offset, width, {
						fromRole: motion.fromTone,
						toRole: base,
						toneProgress: motion.toneProgress,
						sweepPhase: motion.sweepPhase,
					})
			: (columns: number): string => theme.style(base, GLYPH.laneRule.repeat(columns), { bold: true });
	return rule(theme, width, {
		...options,
		fillToken: base,
		rightTail: options.rightTail ?? paint(1, Math.max(0, width - 1)),
		renderFill: (columns, offset) => paint(columns, offset),
	});
}
