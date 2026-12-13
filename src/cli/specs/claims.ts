// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["claims"],
	summary: "list, share or compact the project's recorded claims and worker disputes",
	hidden: false,
	usage: "claims [list] [--check <id>] [--json]",
	effects: ["read"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["claims", "compact"],
		summary: "",
		hidden: false,
		usage: "claims compact [--prune-superseded-before <iso-date>] [--dry-run] [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["claims", "export"],
		summary: "",
		hidden: false,
		usage: "claims export [--check <id>] [--out <file>]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["claims", "import"],
		summary: "",
		hidden: false,
		usage: "claims import <file> [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["claims", "show"],
		summary: "",
		hidden: false,
		usage: "claims show <id-prefix> [--json]",
	}),
] as const;
