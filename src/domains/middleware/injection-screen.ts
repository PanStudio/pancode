// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ToolNames } from "../../core/tool-names.js";
import { INSTRUCTION_SHAPED_WARNING } from "../../core/untrusted-content.js";
import type { MiddlewareRuleDefinition } from "./runtime.js";

const INJECTION_SCREENED_TOOLS = [
	ToolNames.WebFetch,
	ToolNames.WebRead,
	ToolNames.Read,
	ToolNames.Grep,
	ToolNames.Find,
	ToolNames.Bash,
	ToolNames.Dispatch,
	ToolNames.Monitor,
] as const;

/** Raw-body marker detection is supplied by the registry before result shaping. */
export const INJECTION_SCREEN_RULE: MiddlewareRuleDefinition = {
	rule: {
		id: "safety.untrusted-instructions",
		source: "builtin",
		description: "Warn when external tool data contains instruction-shaped markers",
		enabled: true,
		hooks: ["after_tool"],
		effectKinds: ["annotate_tool_result"],
	},
	evidence: "flag:untrustedInstructionMarkers@tool-result",
	toolNames: [...INJECTION_SCREENED_TOOLS],
	predicate: (input) => input.metadata?.untrustedInstructionMarkers === true,
	effects: [
		{
			kind: "annotate_tool_result",
			severity: "warn",
			message: INSTRUCTION_SHAPED_WARNING,
		},
	],
};
