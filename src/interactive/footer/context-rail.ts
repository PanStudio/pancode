// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Context occupancy and thinking as the footer and its opened form read them. */

import type { LiveBudgetView } from "../../domains/context/budget/live-view.js";
import type { ContextUsageBreakdown } from "../../domains/session/context-accounting.js";
import type { ContextLedger } from "../../domains/session/context-ledger.js";
import { finiteNonNegative } from "../context-bar.js";
import { GLYPH } from "../theme/index.js";

/** The published numbers an occupancy reading needs. */
export interface ContextOccupancyFacts {
	/** Identifies the published accounting used by the meter; ledger stays diagnostic. */
	budget?: Pick<LiveBudgetView, "revision" | "historical" | "inputSource">;
	used: number | null;
	contextWindow: number | null;
	toolSchemaTokens: number | null;
	breakdown?: ContextUsageBreakdown | null;
	ledger?: ContextLedger | null;
}

export function contextBreakdownForBar(context: ContextOccupancyFacts): ContextUsageBreakdown | undefined {
	const reportedUsed = finiteNonNegative(context.used);
	const toolTokens = finiteNonNegative(context.toolSchemaTokens);
	const source = context.breakdown;
	if (!source) {
		if (reportedUsed <= 0 && toolTokens <= 0) return undefined;
		return {
			systemPromptTokens: 0,
			toolSchemaTokens: Math.min(toolTokens, reportedUsed),
			messageTokens: Math.max(0, reportedUsed - toolTokens),
			pendingUserTokens: 0,
		};
	}
	const system = finiteNonNegative(source.systemPromptTokens);
	const tools = finiteNonNegative(source.toolSchemaTokens);
	const conversation = finiteNonNegative(source.messageTokens) + finiteNonNegative(source.pendingUserTokens);
	const total = system + tools + conversation;
	if (reportedUsed <= 0 || total <= 0) {
		return {
			systemPromptTokens: system,
			toolSchemaTokens: tools,
			messageTokens: conversation,
			pendingUserTokens: 0,
		};
	}
	if (reportedUsed >= total) {
		return {
			systemPromptTokens: system,
			toolSchemaTokens: tools,
			messageTokens: conversation + (reportedUsed - total),
			pendingUserTokens: 0,
		};
	}
	const scale = reportedUsed / total;
	return {
		systemPromptTokens: system * scale,
		toolSchemaTokens: tools * scale,
		messageTokens: conversation * scale,
		pendingUserTokens: 0,
	};
}

/**
 * Where the occupancy reading came from: a restored session's saved figure, a live
 * estimate, or a measured reading, which needs no word.
 */
export function contextReadingQualifier(context: Pick<ContextOccupancyFacts, "budget" | "used">): string {
	if (context.budget?.inputSource === "historical") return "saved";
	return context.budget?.inputSource === "estimated" && context.used !== null ? GLYPH.estimate : "";
}

export interface ThinkingRailFacts {
	label: string;
	/** Why the level differs from the one asked for. */
	note?: string;
	/** Nothing to say: the route has no reasoning control. */
	quiet?: boolean;
}
