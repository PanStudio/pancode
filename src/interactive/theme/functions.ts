// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isHarnessExtensionToolName, isMcpToolName } from "../../core/tool-names.js";
import type { ToolClass } from "../../tools/presentation.js";
import { type PancodeTheme, VERB_ROLES, type VerbCategory } from "./tokens.js";

/**
 * The one map from a call to its verb's colour (product spec §6). A row's class already says what kind of act it is;
 * the six categories group the classes the operator tells apart by colour. A question to the operator, a decision
 * and a declared outcome are what the session comes to know, so interaction reads as knowledge.
 */
const CLASS_CATEGORY = {
	observe: "observe",
	search: "observe",
	mutate: "write",
	execute: "shell",
	delegate: "dispatch",
	knowledge: "knowledge",
	interaction: "knowledge",
	network: "external",
	external: "external",
} as const satisfies Record<ToolClass, VerbCategory>;

export function classCategory(toolClass: ToolClass): VerbCategory {
	return CLASS_CATEGORY[toolClass];
}

/**
 * Category identity comes from the tool seam, never from words in prose or paths. MCP and extension names are
 * external wherever they appear, a skill read is knowledge, and a tool with no class is external, as its row is.
 */
export function toolCategory(
	toolName: string,
	toolClass: ToolClass | undefined,
	resourceKind?: string | null,
): VerbCategory {
	if (isMcpToolName(toolName) || isHarnessExtensionToolName(toolName)) return "external";
	if (resourceKind === "skill") return "knowledge";
	return toolClass === undefined ? "external" : CLASS_CATEGORY[toolClass];
}

/** A verb or function label in its category's ink. */
export function verbText(theme: PancodeTheme, category: VerbCategory, label: string): string {
	return theme.fg(VERB_ROLES[category], label);
}

/** A category's gutter mark: the verb's ink without its weight. */
export function verbMark(theme: PancodeTheme, category: VerbCategory, mark: string): string {
	return theme.style(VERB_ROLES[category], mark, { bold: false });
}
