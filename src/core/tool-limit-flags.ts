// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isMcpToolName } from "./tool-names.js";
import type { ToolSurfaceSource } from "./turn-constraints.js";

/**
 * One `--allow-tools`/`--delegate-tools` value: comma-separated capability
 * names, or `none` for no tools. Every entry surface (`run`, the interactive
 * session, `acp`) reads the flag through this, so the three agree. Keep the
 * startup parser independent of the runtime registry.
 */
export function parseToolLimitList(flag: string, value: string): readonly string[] | { error: string } {
	const names = value === "none" ? [] : value.split(",").map((name) => name.trim());
	if (names.some((name) => !isToolLimitEntry(name)))
		return { error: `${flag} needs comma-separated capability names or * globs, or none` };
	return [...new Set(names)];
}

/** One tool name, as a template's turnPolicy.stepTool must give. */
export function isToolLimitName(name: string): boolean {
	return /^[a-zA-Z0-9_.-]+$/.test(name);
}

/**
 * The grammar a limit list accepts: a tool name, or a glob whose `*` stands
 * for any run of characters (`mcp_radius__*`). Native template `allowed-tools`
 * and `delegated-tools` keep entries by this same rule, so a template can name
 * any tool the session flags can. A colon is valid only in an exact, canonical
 * MCP resource capability, never in a glob.
 */
export function isToolLimitEntry(entry: string): boolean {
	return /^[a-zA-Z0-9_.*-]+$/.test(entry) || isMcpToolName(entry);
}

/**
 * Whether a limit list entry names `tool`. A glob is matched when a tool is
 * checked, never expanded at parse time, so it also holds for an MCP tool that
 * registers after the session starts. An entry passed as `tool` matches as
 * literal text, so a list covers a narrower glob (`mcp_*` covers `mcp_a__*`).
 */
export function toolLimitMatches(entry: string, tool: string): boolean {
	if (!entry.includes("*")) return entry === tool;
	let ei = 0;
	let ti = 0;
	let star = -1;
	let match = 0;
	while (ti < tool.length) {
		if (ei < entry.length && entry[ei] === tool[ti]) {
			ei++;
			ti++;
		} else if (ei < entry.length && entry[ei] === "*") {
			star = ei++;
			match = ti;
		} else if (star !== -1) {
			ei = star + 1;
			ti = ++match;
		} else {
			return false;
		}
	}
	while (ei < entry.length && entry[ei] === "*") ei++;
	return ei === entry.length;
}

export function toolLimitListMatches(entries: readonly string[], tool: string): boolean {
	return entries.some((entry) => toolLimitMatches(entry, tool));
}

/** The session-wide tool limits an interactive or ACP session was started with. */
export interface SessionToolLimits {
	allowedTools?: readonly string[];
	toolSurfaceSources?: readonly ToolSurfaceSource[];
	delegatedToolSurfaceSources?: readonly ToolSurfaceSource[];
	delegatedTools?: readonly string[];
	deniedTools?: readonly string[];
	readOnly?: true;
}

export function toolLimitConstraints(
	flag: "--allow-tools" | "--delegate-tools" | "--deny-tools",
	tools: readonly string[],
): SessionToolLimits {
	if (flag === "--deny-tools") return { deniedTools: tools };
	const sources: ToolSurfaceSource[] = [
		{
			tools,
			source: flag,
			remedy: `Restart the session with a wider ${flag} list, then resubmit.`,
		},
	];
	return flag === "--allow-tools"
		? { allowedTools: tools, toolSurfaceSources: sources }
		: { delegatedTools: tools, delegatedToolSurfaceSources: sources };
}

/**
 * A name both allowed and denied is a contradiction, never a silent win for
 * either side (SPEC 6.4): the caller refuses it as a usage error.
 */
export function toolLimitConflict(limits: {
	readonly allowedTools?: readonly string[];
	readonly deniedTools?: readonly string[];
}): string | undefined {
	const allowed = limits.allowedTools;
	if (allowed === undefined || allowed.length === 0) return undefined;
	// Denial subtracts from the allow list; denying every allowed name leaves a run with no tool, which is a conflict.
	return allowed.every((name) => toolLimitListMatches(limits.deniedTools ?? [], name))
		? `--deny-tools removes every tool --allow-tools names (${allowed.join(", ")}); the run would have none`
		: undefined;
}
