// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Full-width selection band for focused header and tour chrome items.
 */
import { padAnsi, pancodeTheme, SGR_RESET } from "./theme/index.js";

/**
 * `line` padded to `width` cells on the selection band. Every span the theme paints ends in a full reset, so the band
 * opens again after each one.
 */
export function headerBand(line: string, width: number): string {
	const open = pancodeTheme().bg("selectionBackground", "").replace(SGR_RESET, "");
	if (!open) return padAnsi(line, width);
	return `${open}${padAnsi(line, width).replaceAll(SGR_RESET, `${SGR_RESET}${open}`)}${SGR_RESET}`;
}
