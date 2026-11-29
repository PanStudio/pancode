// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["memory"],
	summary: "list, propose, promote, approve, reject, prune, or consolidate memory",
	hidden: false,
});

const SCOPE_FLAGS = [
	{ name: "--scope", value: ["repo", "global", "runtime", "agent"] },
	{ name: "--repository", value: "path" },
	{ name: "--acknowledge-global", value: "boolean" },
	{ name: "--runtime", value: "string" },
	{ name: "--agent", value: "string" },
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["memory", "propose"], flags: SCOPE_FLAGS },
	{ path: ["memory", "promote"], flags: SCOPE_FLAGS },
];
