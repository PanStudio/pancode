// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

const QUIET_ZONE = 4;

/**
 * Render a QR matrix as compact half-block text rows with a 4-module quiet zone.
 * Set `lightInk` on dark terminals so the light ground is drawn with ink and dark modules stay background,
 * keeping the code dark-on-light without ANSI colour escapes.
 */
export function qrTextRows(matrix: ReadonlyArray<ReadonlyArray<boolean>>, lightInk: boolean): string[] {
	const size = matrix.length;
	if (size === 0) return [];
	const padded = size + QUIET_ZONE * 2;
	const inkAt = (row: number, col: number): boolean => {
		if (row >= padded) return false;
		const inMatrix = row >= QUIET_ZONE && row < QUIET_ZONE + size && col >= QUIET_ZONE && col < QUIET_ZONE + size;
		const dark = inMatrix ? Boolean(matrix[row - QUIET_ZONE]?.[col - QUIET_ZONE]) : false;
		return lightInk ? !dark : dark;
	};
	const rows: string[] = [];
	for (let row = 0; row < padded; row += 2) {
		let line = "";
		for (let col = 0; col < padded; col++) {
			const top = inkAt(row, col);
			const bottom = inkAt(row + 1, col);
			line += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
		}
		rows.push(line);
	}
	return rows;
}

/** Render a QR matrix as an SVG path with a 4-module quiet zone for a `0 0 size size` viewBox. */
export function qrSvgPath(matrix: ReadonlyArray<ReadonlyArray<boolean>>): { size: number; d: string } {
	const n = matrix.length;
	if (n === 0) return { size: 0, d: "" };
	const segments: string[] = [];
	for (let y = 0; y < n; y++) {
		const row = matrix[y];
		if (!row) continue;
		let x = 0;
		while (x < n) {
			if (!row[x]) {
				x++;
				continue;
			}
			let end = x + 1;
			while (end < n && row[end]) end++;
			const run = end - x;
			segments.push(`M${x + QUIET_ZONE} ${y + QUIET_ZONE}h${run}v1h-${run}z`);
			x = end;
		}
	}
	return { size: n + QUIET_ZONE * 2, d: segments.join("") };
}
