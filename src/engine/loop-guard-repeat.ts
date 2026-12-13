// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { gitCallIdentity } from "../core/git-inspect.js";
import { withoutLeadingCdTo } from "../core/leading-cd.js";
import { ToolNames } from "../core/tool-names.js";
import { effectiveToolCall } from "../core/tool-surface.js";
import { hashToolCall } from "../domains/safety/loop-detector.js";

/**
 * Arguments that only change how much of the same answer comes back, never
 * which answer it is. Stripped from the stagnation fingerprint so a model
 * cycling limit/offset escalations on an otherwise identical call is caught,
 * while genuinely different queries (new pattern, new path) reset the streak.
 */
export const SIZE_ONLY_ARG_KEYS = new Set(["limit", "offset", "max_bytes", "context"]);

/**
 * A bash call keyed as the command after a leading `cd` into the directory it already runs in, the base bash itself
 * resolves, so `cd <root> && npm test` and `npm test` are one repeat (XR-9). What runs is untouched.
 */
function repeatArgs(
	tool: string,
	args: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
	// Rewording finish's limitations must not reset the repeat streak of bare finish calls that each ask for the reply.
	if (tool === ToolNames.Finish) return {};
	if (tool !== ToolNames.Bash || typeof args?.command !== "string") return args;
	const base =
		typeof args.cwd === "string" && args.cwd.length > 0 ? path.resolve(process.cwd(), args.cwd) : process.cwd();
	const command = withoutLeadingCdTo(args.command, base);
	return command === args.command ? args : { ...args, command };
}

export function callIdentity(tool: string, args: Record<string, unknown> | undefined): string {
	const git = tool === ToolNames.Git && args !== undefined ? gitCallIdentity(args) : null;
	return hashToolCall(tool, git ?? repeatArgs(tool, args) ?? {});
}

/**
 * The repeat identity of a call as the model wrote it: a gateway `op=call` is
 * judged as the capability it runs, the same unwrapping the hook applies, so
 * the superseded stage and the loop guard agree on what counts as the same call.
 */
export function effectiveCallIdentity(toolName: string, args: unknown): string {
	const unwrapped = effectiveToolCall(toolName, args);
	return callIdentity(unwrapped.toolName, unwrapped.args);
}

export function stagnationFingerprint(tool: string, args: Record<string, unknown> | undefined): string {
	const reduced: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(repeatArgs(tool, args) ?? {})) {
		if (!SIZE_ONLY_ARG_KEYS.has(key)) reduced[key] = value;
	}
	return hashToolCall(tool, reduced);
}
