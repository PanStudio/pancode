// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { GLYPH, type PancodeTheme, type PancodeToken, type RuleOptions, rule } from "./theme/index.js";

export interface EditorRailState {
	phase: "idle" | "working" | "attention";
	yolo: boolean;
	animate: boolean;
	now: number;
	/** The rail's own ink while a decision owns the editor; otherwise the composer rail, or the attention rail in yolo. */
	tone?: PancodeToken;
}

/** Presentation only. Rails stay static so the decision island's timer edge owns motion. */
export function renderEditorRail(
	theme: PancodeTheme,
	width: number,
	options: RuleOptions,
	state: EditorRailState,
): string {
	const base: PancodeToken = state.tone ?? (state.yolo ? "attentionRail" : "composerRail");
	const paint = (columns: number): string => theme.style(base, GLYPH.laneRule.repeat(columns), { bold: true });
	return rule(theme, width, {
		...options,
		fillToken: base,
		rightTail: options.rightTail ?? paint(1),
		renderFill: (columns) => paint(columns),
	});
}
