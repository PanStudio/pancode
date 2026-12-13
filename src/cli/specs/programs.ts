// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["programs"],
	summary: "pinned external programs PanCode can drive",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["programs", "install"],
		summary: "provision claude-sdk, copilot-sdk, browser, or a pinned tool from programs list",
		hidden: false,
		usage: "programs install <id> [--force] [--json]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["programs", "list"],
		summary: "the pinned tool table and where each tool resolves",
		hidden: false,
		usage: "programs list [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["programs", "remove"],
		summary: "delete every vendored version of a tool",
		hidden: false,
		usage: "programs remove <id>|--all [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["programs", "status"],
		summary: "one vendored tool in detail",
		hidden: false,
		usage: "programs status <id> [--json]",
		effects: ["read"],
	}),
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["programs", "install"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
];
