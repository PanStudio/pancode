// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The segmented context bar, a leaf that reaches only the meter glyphs and the
 * theme, so it never pulls the footer's dispatch and worker modules along.
 */

import { contextBarGlyphs, largestRemainderCells, subCellFrontierGlyph } from "./context-meter.js";
import type { PancodeTheme, PancodeToken } from "./theme/index.js";

type SegmentBreakdownInput = {
	systemPromptTokens: number;
	toolSchemaTokens: number;
	messageTokens: number;
	pendingUserTokens: number;
};

export function finiteNonNegative(value: number | null | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function buildSegmentedContextBar(
	theme: PancodeTheme,
	barWidth: number,
	contextWindow: number,
	breakdown: SegmentBreakdownInput | undefined,
): string {
	const cells = Math.max(0, Math.floor(Number.isFinite(barWidth) ? barWidth : 0));
	const glyphs = contextBarGlyphs();

	if (contextWindow <= 0 || !Number.isFinite(contextWindow) || !breakdown) {
		return theme.fg("meterFree", glyphs.free.repeat(cells));
	}

	const system = finiteNonNegative(breakdown.systemPromptTokens);
	const tools = finiteNonNegative(breakdown.toolSchemaTokens);
	const conversation = finiteNonNegative(breakdown.messageTokens) + finiteNonNegative(breakdown.pendingUserTokens);
	const categoryTotal = system + tools + conversation;
	const used = Math.max(0, Math.min(categoryTotal, contextWindow));
	const totalEighths =
		used > 0 && cells > 0 ? Math.min(cells * 8, Math.max(1, Math.round((used / contextWindow) * cells * 8))) : 0;
	const fullCells = Math.floor(totalEighths / 8);
	const frontierEighth = totalEighths % 8;

	const scale = categoryTotal > 0 && used < categoryTotal ? used / categoryTotal : 1;
	const weights = [system * scale, tools * scale, conversation * scale] as const;
	const weightSum = weights[0] + weights[1] + weights[2];
	const [systemCells = 0, toolCells = 0, conversationCells = 0] =
		fullCells > 0 && weightSum > 0 ? largestRemainderCells(weights, weightSum, fullCells) : [0, 0, 0];

	let frontierPart = "";
	if (frontierEighth > 0 && fullCells < cells) {
		// Frontier carries the rightmost filled category's ink (never status amber/red).
		const frontierRole: PancodeToken =
			conversationCells > 0 || (fullCells === 0 && weights[2] >= weights[1] && weights[2] >= weights[0])
				? "meterConversation"
				: toolCells > 0 || (fullCells === 0 && weights[1] >= weights[0])
					? "meterTools"
					: "meterSystem";
		frontierPart = theme.fg(frontierRole, subCellFrontierGlyph(frontierEighth));
	}

	const freeCells = Math.max(0, cells - fullCells - (frontierPart.length > 0 ? 1 : 0));
	const systemPart = systemCells > 0 ? theme.fg("meterSystem", glyphs.filled.repeat(systemCells)) : "";
	const toolPart = toolCells > 0 ? theme.fg("meterTools", glyphs.filled.repeat(toolCells)) : "";
	const conversationPart =
		conversationCells > 0 ? theme.fg("meterConversation", glyphs.filled.repeat(conversationCells)) : "";
	const freePart = freeCells > 0 ? theme.fg("meterFree", glyphs.free.repeat(freeCells)) : "";
	return `${systemPart}${toolPart}${conversationPart}${frontierPart}${freePart}`;
}
