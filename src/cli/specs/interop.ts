// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["interop"],
	summary: "detected external coding agents and how far each one is wired",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["interop", "adopt"],
		summary: "",
		hidden: false,
		usage:
			"interop adopt <host> [--kind skill|agent|prompt|plugin|mcp|hook|instructions] [--project|--user] [--yes] [--dry-run] [--verbose] [--json]",
	}),
	defineCommandSpec({
		path: ["interop", "inspect"],
		summary: "show host inventory and connection state",
		hidden: false,
		usage: "interop inspect [--json]",
		effects: ["read"],
	}),
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["interop", "adopt"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
