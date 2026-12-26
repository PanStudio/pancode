// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeTheme } from "./tokens.js";

/** A verb is amber when its call changed or ran something and plain when it only looked. */
export function verbText(theme: PancodeTheme, acts: boolean, label: string): string {
	return acts ? theme.fg("verbActs", label) : theme.style("heading", label, { bold: true });
}

/** A row's gutter mark: the verb's ink without its weight. */
export function verbMark(theme: PancodeTheme, acts: boolean, mark: string): string {
	return theme.style(acts ? "verbActs" : "heading", mark, { bold: false });
}
