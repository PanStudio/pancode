// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["archive"],
	summary: "export or import PanCode project/resource archives",
	hidden: false,
	effects: ["read", "write-local", "network"],
});

export const leaves = [
	defineCommandSpec({
		path: ["archive", "export"],
		summary: "",
		hidden: false,
		usage:
			"archive export --out <path> [--project|--user|--both] [--context] [--prompts] [--skills] [--agents] [--playbooks] [--settings] [--extensions] [--all] [--dry-run] [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["archive", "import"],
		summary: "",
		hidden: false,
		usage: "archive import <path> [--dry-run] [--force] [--project|--user] [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["archive", "inspect"],
		summary: "",
		hidden: false,
		usage: "archive inspect <path> [--json]",
		effects: ["read"],
	}),
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["archive", "import"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
];
