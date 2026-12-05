// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { visibleWidth } from "../engine/tui.js";

const KITTY = "\x1b_G";
const ITERM_IMAGE = "\x1b]1337;File=";

export function isGraphicsRow(row: string): boolean {
	return row.includes(KITTY) || row.includes(ITERM_IMAGE);
}

function continuation(row: string): boolean {
	return row === "" || (!isGraphicsRow(row) && visibleWidth(row) === 0);
}

/** The first safe cut at or after `at`. Pi reserves the zero-width rows following a Kitty placement, up to r=. */
export function afterCanvasImage(lines: readonly string[], at: number): number {
	if (at <= 0 || at >= lines.length || !continuation(lines[at] as string)) return at;
	for (let i = at - 1; i >= 0; i--) {
		const row = lines[i] as string;
		const start = row.indexOf(KITTY);
		if (start >= 0) {
			const end = row.indexOf(";", start + KITTY.length);
			if (end < 0) return at;
			const rows = Number(/(?:^|,)r=(\d+)(?:,|$)/u.exec(row.slice(start + KITTY.length, end))?.[1] ?? 1);
			const limit = Math.min(lines.length, i + rows);
			let cut = at;
			while (cut < limit && continuation(lines[cut] as string)) cut++;
			return cut;
		}
		if (!continuation(row)) break;
	}
	return at;
}
