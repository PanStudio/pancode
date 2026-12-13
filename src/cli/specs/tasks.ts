// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["tasks"],
	summary: "list, add, edit, reorder, hand, block, unblock, finish, or remove project operator tasks",
	hidden: false,
	usage: "tasks [list] [--all] [--json]",
	effects: ["read"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["tasks", "add"],
		summary: "",
		hidden: false,
		usage: "tasks add [--note <text>] [--expect <path>] [--verify <checkId>[:<duration>]] [--json] <text>",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "edit"],
		summary: "",
		hidden: false,
		usage:
			"tasks edit <uN> [--title <text>] [--note <text> | --clear-note] [--expect <path>] [--verify <checkId>[:<duration>]] [--clear-acceptance] [--json] [<text>]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "reorder"],
		summary: "",
		hidden: false,
		usage: "tasks reorder <uN> (--before <uM> | --after <uM> | --top | --bottom) [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "block"],
		summary: "",
		hidden: false,
		usage: "tasks block <uN> [--json] <reason>",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "unblock"],
		summary: "",
		hidden: false,
		usage: "tasks unblock <uN> [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "done"],
		summary: "",
		hidden: false,
		usage: "tasks done|remove <uN> [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "remove"],
		summary: "",
		hidden: false,
		usage: "tasks done|remove <uN> [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["tasks", "hand"],
		summary: "",
		hidden: false,
		usage: "tasks hand <uN> [--session <id>] [--json]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["tasks", "list"],
		summary: "",
		hidden: false,
		usage: "tasks list [--all] [--json]",
	}),
] as const;
