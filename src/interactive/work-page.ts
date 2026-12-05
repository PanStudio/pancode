// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type BoxIslandOptions, boxIsland, type PancodeTheme, widthClass } from "./theme/index.js";

/** Short docks and narrow pages keep their compact, uninterrupted reading order. */
export function roomyWorkPage(width: number, rows: number): boolean {
	const size = widthClass(width);
	return (size === "W4" || size === "W5") && rows >= 22;
}

export const WORK_CARD_GAP = 2;
/** A top and bottom border, and one row of breathing room inside each. */
export const WORK_CARD_ROWS = 4;

/** A row of footer-style islands. Equal baselines keep adjacent sections together. */
export function workPageDeck(theme: PancodeTheme, cards: readonly BoxIslandOptions[]): string[] {
	if (cards.length === 0) return [];
	const height = Math.max(...cards.map((card) => card.lines.length));
	const islands = cards.map((card) =>
		boxIsland(theme, { ...card, lines: ["", ...card.lines, ...Array<string>(height - card.lines.length + 1).fill("")] }),
	);
	return Array.from({ length: height + WORK_CARD_ROWS }, (_, row) =>
		islands.map((island) => island[row]).join(" ".repeat(WORK_CARD_GAP)),
	);
}

/** Keep a short page in the upper third of its spare space. */
export function workPageTop(height: number, rows: number): number {
	return Math.max(0, Math.floor((rows - height) / 3));
}

export function balanceWorkPage(lines: string[], rows: number): string[] {
	const margin = workPageTop(lines.length, rows);
	return margin ? [...Array<string>(margin).fill(""), ...lines] : lines;
}
