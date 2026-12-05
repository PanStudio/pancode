// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { terminalBackground } from "../core/terminal-background.js";
import { type ColorDepth, colorDepth } from "../core/terminal-preferences.js";
import { resolveRole, roleDimsWithoutColor, type SemanticRole } from "../core/theme-roles.js";
import { sgrFor } from "../core/theme-sgr.js";

/**
 * Semantic roles painted from the same palette the TUI uses, through core rather than the interactive theme, which a
 * pane process must not load. Every span closes exactly what it opened.
 */
export interface RolePaint {
	fg(role: SemanticRole, text: string, bold?: boolean): string;
	dim(text: string): string;
}

export function createRolePaint(depth: ColorDepth = colorDepth()): RolePaint {
	const background = terminalBackground();
	const spans = new Map<string, { open: string; close: string }>();
	const span = (role: SemanticRole, bold: boolean): { open: string; close: string } => {
		const key = `${role}:${bold}`;
		let found = spans.get(key);
		if (found === undefined) {
			const resolved = resolveRole(role);
			const strong = bold || resolved.bold === true;
			const dim = depth === "none" && !strong && roleDimsWithoutColor(role);
			const color = sgrFor({ fg: resolved.color, fgRole: role, bold: strong }, depth, background);
			const intensityClose = (strong || dim) && !color.close.split(";").includes("22") ? "22" : "";
			found = {
				open: [strong ? "1" : "", dim ? "2" : "", color.open].filter((part) => part.length > 0).join(";"),
				close: [color.close, intensityClose].filter((part) => part.length > 0).join(";"),
			};
			spans.set(key, found);
		}
		return found;
	};
	return {
		fg(role, text, bold = false): string {
			if (text.length === 0) return text;
			const { open, close } = span(role, bold);
			return open.length === 0 ? text : `\u001b[${open}m${text}\u001b[${close}m`;
		},
		dim(text): string {
			return text.length > 0 ? `\u001b[2m${text}\u001b[22m` : text;
		},
	};
}
