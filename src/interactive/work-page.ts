// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type BoxIslandOptions, boxIsland, type PancodeTheme, widthClass } from "./theme/index.js";

/** Short docks and narrow pages keep their compact, uninterrupted reading order. */
export function roomyWorkPage(width: number, rows: number): boolean {
	const size = widthClass(width);
	return (size === "W4" || size === "W5") && rows >= 22;
}

export const WORK_CARD_GAP = 2;
/** A work card spends only its top and bottom borders on chrome. */
export const WORK_CARD_ROWS = 2;

/** A row of footer-style islands. Equal baselines keep adjacent sections together. */
export function workPageDeck(theme: PancodeTheme, cards: readonly BoxIslandOptions[]): string[] {
	if (cards.length === 0) return [];
	const height = Math.max(...cards.map((card) => card.lines.length));
	const islands = cards.map((card) =>
		boxIsland(theme, { ...card, lines: [...card.lines, ...Array<string>(height - card.lines.length).fill("")] }),
	);
	return Array.from({ length: height + WORK_CARD_ROWS }, (_, row) =>
		islands.map((island) => island[row]).join(" ".repeat(WORK_CARD_GAP)),
	);
}

/** Roomy pages start one row below the rail unless the content needs that row. */
export function workPageTop(height: number, rows: number): number {
	return height + 1 <= rows ? 1 : 0;
}

export function balanceWorkPage(lines: string[], rows: number): string[] {
	return workPageTop(lines.length, rows) ? ["", ...lines] : lines;
}
