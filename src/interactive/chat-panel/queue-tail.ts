// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The chat panel's live queue preview tail: owns unacknowledged local staging tokens (`sending`)
 * and memoizes the bounded transient rows rendered below the active transcript from the loop's
 * read-only `PendingOperatorMessage[]` snapshot.
 */

import { leadingCopyMark, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import type { PendingOperatorMessage } from "../../session-control/chat-loop.js";
import { type QueuedUserRenderOptions, renderQueuedUserCompactRow, renderQueuedUserLines } from "../chat-entry-rows.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import type { ChatPanelScope } from "./scope.js";

/** Maximum operator preview blocks shown simultaneously in the transcript tail. */
const MAX_VISIBLE_BLOCKS = 3;
const EMPTY_PENDING: readonly PendingOperatorMessage[] = Object.freeze([]);
export const EMPTY_TAIL_ROWS: readonly string[] = Object.freeze([]);

interface QueueTailRender {
	readonly rows: readonly string[];
	/** True when a blank separator row should sit between real transcript history and `rows`. */
	readonly gap: boolean;
}

const EMPTY_TAIL: QueueTailRender = Object.freeze({ rows: EMPTY_TAIL_ROWS, gap: false });

interface StagedPrompt {
	readonly text: string;
	readonly note?: string;
}

interface TailItem {
	readonly state: "queued" | "sending";
	readonly kind?: PendingOperatorMessage["kind"];
	readonly text: string;
	readonly note?: string;
	readonly held?: boolean;
}

interface TailMemo {
	readonly snapshot: readonly PendingOperatorMessage[];
	readonly stagingVersion: number;
	readonly width: number;
	readonly budget: number;
	readonly hasHistory: boolean;
	readonly epoch: number;
	readonly marks: boolean;
	readonly result: QueueTailRender;
}

/** Fit the `+N earlier` indicator cleanly within `width` without overflowing narrow panes. */
function formatOmittedRow(count: number, width: number): string {
	const label = `+${count} earlier`;
	const indented = `  ${label}`;
	const raw = visibleWidth(indented) <= width ? indented : label;
	const ellipsis = visibleWidth(GLYPH.ellipsis) <= width ? GLYPH.ellipsis : "";
	const fitted = visibleWidth(raw) <= width ? raw : truncateToWidth(raw, width, ellipsis, false);
	return pancodeTheme().fg("annotation", fitted);
}

/** Append a fitted ellipsis to a clipped row while preserving any leading invisible fullscreen copy mark. */
function clipRowWithEllipsis(row: string, width: number, marks: boolean): string {
	const mark = marks ? leadingCopyMark(row) : undefined;
	const prefixMark = mark !== undefined ? row.slice(0, mark.length) : "";
	const visible = mark !== undefined ? row.slice(mark.length) : row;
	const ell = GLYPH.ellipsis;
	const ellWidth = visibleWidth(ell);
	if (ellWidth > width) {
		return `${prefixMark}${truncateToWidth(visible, width, "", false)}`;
	}
	const styledEll = pancodeTheme().fg("annotation", ell);
	if (visibleWidth(visible) + ellWidth <= width) {
		return `${prefixMark}${visible}${styledEll}`;
	}
	const trimmed = truncateToWidth(visible, width - ellWidth, "", false);
	return `${prefixMark}${trimmed}${styledEll}`;
}

function toRenderOptions(item: TailItem, width: number, marks: boolean): QueuedUserRenderOptions {
	return {
		text: item.text,
		width,
		state: item.state,
		marks,
		...(item.kind !== undefined ? { kind: item.kind } : {}),
		...(item.held !== undefined ? { held: item.held } : {}),
		...(item.note !== undefined ? { note: item.note } : {}),
	};
}

/** Render the bounded tail for `items` in canonical order within `budget` rows (separator included). */
function buildTailRender(
	items: readonly TailItem[],
	width: number,
	budget: number,
	hasHistory: boolean,
	marks: boolean,
): QueueTailRender {
	const safeWidth = Math.floor(width);
	const safeBudget = Math.floor(budget);
	if (items.length === 0 || safeWidth <= 0 || safeBudget <= 0) return EMPTY_TAIL;

	const gap = hasHistory && safeBudget >= 2;
	const contentBudget = gap ? safeBudget - 1 : safeBudget;
	const candidates = items.length > MAX_VISIBLE_BLOCKS ? items.slice(items.length - MAX_VISIBLE_BLOCKS) : items;
	const baseOmitted = items.length - candidates.length;

	// Very short available area: prefer a fitted one-row status + text preview over a bare header.
	if (contentBudget === 1) {
		const newest = candidates[candidates.length - 1];
		if (newest === undefined) return EMPTY_TAIL;
		const row = renderQueuedUserCompactRow(toRenderOptions(newest, safeWidth, marks));
		return row.length === 0 ? EMPTY_TAIL : Object.freeze({ rows: Object.freeze([row]), gap });
	}

	const renderedBlocks = candidates
		.map((item) => renderQueuedUserLines(toRenderOptions(item, safeWidth, marks)))
		.filter((block) => block.length > 0);
	if (renderedBlocks.length === 0) return EMPTY_TAIL;

	// Drop older blocks first before clipping the newest multiline body; keep canonical order.
	for (let start = 0; start < renderedBlocks.length; start += 1) {
		const kept = renderedBlocks.slice(start);
		const omittedCount = baseOmitted + start;
		const indicatorRows = omittedCount > 0 ? 1 : 0;
		let total = indicatorRows + (kept.length - 1);
		for (const block of kept) total += block.length;
		if (total <= contentBudget) {
			const rows: string[] = [];
			if (omittedCount > 0) rows.push(formatOmittedRow(omittedCount, safeWidth));
			for (let index = 0; index < kept.length; index += 1) {
				if (index > 0) rows.push("");
				rows.push(...(kept[index] as readonly string[]));
			}
			return Object.freeze({ rows: Object.freeze(rows), gap });
		}
	}

	// Only the newest block remains and still exceeds the budget (or only fits without the indicator).
	const newestBlock = renderedBlocks[renderedBlocks.length - 1] as readonly string[];
	const omittedCount = items.length - 1;
	const showIndicator = omittedCount > 0 && contentBudget >= 3;
	const blockBudget = contentBudget - (showIndicator ? 1 : 0);
	const rows: string[] = [];
	if (showIndicator) rows.push(formatOmittedRow(omittedCount, safeWidth));
	if (newestBlock.length <= blockBudget) {
		rows.push(...newestBlock);
	} else {
		const clipped = newestBlock.slice(0, blockBudget);
		const last = clipped.length - 1;
		if (last >= 0) clipped[last] = clipRowWithEllipsis(clipped[last] as string, safeWidth, marks);
		rows.push(...clipped);
	}
	return Object.freeze({ rows: Object.freeze(rows), gap });
}

export function createChatQueueTail(scope: ChatPanelScope) {
	const { options } = scope;
	let generation = 0;
	let nextToken = 0;
	let stagingVersion = 0;
	const staged = new Map<number, StagedPrompt>();
	let memo: TailMemo | null = null;

	const stagePendingUser = (text: string, note?: string): (() => void) => {
		const token = ++nextToken;
		const ownedGeneration = generation;
		staged.set(token, { text, ...(note !== undefined ? { note } : {}) });
		stagingVersion += 1;
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			if (ownedGeneration !== generation) return;
			if (staged.delete(token)) stagingVersion += 1;
		};
	};

	const render = (width: number, budget: number, hasHistory: boolean, marks: boolean): QueueTailRender => {
		const snapshot = options.getPendingOperatorMessages?.() ?? EMPTY_PENDING;
		const epoch = skinEpoch();
		if (
			memo !== null &&
			memo.snapshot === snapshot &&
			memo.stagingVersion === stagingVersion &&
			memo.width === width &&
			memo.budget === budget &&
			memo.hasHistory === hasHistory &&
			memo.epoch === epoch &&
			memo.marks === marks
		) {
			return memo.result;
		}
		let result: QueueTailRender;
		if (snapshot.length === 0 && staged.size === 0) {
			result = EMPTY_TAIL;
		} else {
			const items: TailItem[] = [];
			for (const entry of snapshot) {
				items.push({
					state: "queued",
					kind: entry.kind,
					text: entry.text,
					held: entry.held,
					...(entry.note !== undefined ? { note: entry.note } : {}),
				});
			}
			for (const local of staged.values()) {
				items.push({
					state: "sending",
					text: local.text,
					...(local.note !== undefined ? { note: local.note } : {}),
				});
			}
			result = buildTailRender(items, width, budget, hasHistory, marks);
		}
		memo = { snapshot, stagingVersion, width, budget, hasHistory, epoch, marks, result };
		return result;
	};

	const reset = (): void => {
		generation += 1;
		staged.clear();
		stagingVersion += 1;
		memo = null;
	};

	return { stagePendingUser, render, reset };
}
