// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["memory"],
	summary: "list, propose, promote, approve, reject, forget, undo, log, or consolidate memory",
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
	{
		path: ["memory", "forget"],
		flags: [
			{ name: "--purge", value: "boolean" },
			{ name: "--after", value: "string" },
			{ name: "--into", value: "string" },
			{ name: "--reason", value: "string" },
			{ name: "--json", value: "boolean" },
		],
	},
	{ path: ["memory", "undo"], flags: [{ name: "--json", value: "boolean" }] },
	{ path: ["memory", "log"], flags: [{ name: "--json", value: "boolean" }] },
	{
		path: ["memory", "consolidate"],
		flags: [
			{ name: "--distill", value: "boolean" },
			{ name: "--json", value: "boolean" },
		],
	},
];
