// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["context"],
	summary: "show project context status (PANCODE.md, preload, codemap)",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["context", "init"], flags: [{ name: "--global", aliases: ["--include-global"], value: "boolean" }] },
	{ path: ["context", "reset"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
	{
		path: ["context", "replay"],
		flags: [
			{ name: "--policies", value: "string" },
			{ name: "--profile", value: "string" },
			{ name: "--budgets", value: "string" },
			{ name: "--threshold", value: "number" },
			{ name: "--target", value: "number" },
			{ name: "--protect-last-turns", value: "number" },
			{ name: "--protect-last-steps", value: "number" },
			{ name: "--min-evictable-tokens", value: "number" },
			{ name: "--rearm-fraction", value: "number" },
			{ name: "--overflow-fraction", value: "number" },
			{ name: "--seed", value: "number" },
			{ name: "--no-filter", value: "boolean" },
			{ name: "--json", value: "path" },
			{ name: "--md", value: "path" },
		],
	},
];
