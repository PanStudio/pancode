// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["session"],
	summary: "list, attach, reattach, inspect, export, list prompts, fork, compact, rename, remove or terminate sessions",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["session", "artifacts"],
		summary: "",
		hidden: false,
		usage: "session artifacts <session> [read <id>] [--all-projects] [--json]",
	}),
	defineCommandSpec({
		path: ["session", "attach"],
		summary: "",
		hidden: false,
		usage: "session attach <id> [--role observer|approver|pair] [--label <name>] [--json]",
	}),
	defineCommandSpec({
		path: ["session", "compact"],
		summary: "",
		hidden: false,
		usage: "session compact <session> [--instructions <text>] [--json]",
		effects: ["read", "write-local", "network", "model"],
	}),
	defineCommandSpec({
		path: ["session", "export"],
		summary: "",
		hidden: false,
		usage: "session export <session> [--format md|html|jsonl] [--out <path>] [--all-projects] [--json]",
	}),
	defineCommandSpec({
		path: ["session", "fork"],
		summary: "",
		hidden: false,
		usage: "session fork <session> [--at <turnId>] [--name <name>] [--json]",
	}),
	defineCommandSpec({
		path: ["session", "history"],
		summary: "",
		hidden: false,
		usage: "session history [--all-projects] [--limit N] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "inspect"],
		summary: "",
		hidden: false,
		usage: "session inspect <id> [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "list"],
		summary: "",
		hidden: false,
		usage: "session list [--cwd <path>] [--include-saved] [--all] [--stale] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "start"],
		summary: "",
		hidden: false,
		usage: "session start --cwd <path> [--resume <id>] [--request-id <id>] [--json]",
	}),
	defineCommandSpec({
		path: ["session", "prompts"],
		summary: "",
		hidden: false,
		usage: "session prompts [<session>] [--out <path>] [--all-projects] [--json]",
	}),
	defineCommandSpec({
		path: ["session", "reattach"],
		summary: "return to the full persistent terminal (Linux with herdr)",
		hidden: false,
		usage: "session reattach <id>",
		longRunning: true,
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["session", "rename"],
		summary: "",
		hidden: false,
		usage: "session rename <session> <name> [--json]",
	}),
	defineCommandSpec({
		path: ["session", "remove"],
		summary: "",
		hidden: false,
		usage: "session remove <session> [--yes] [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["session", "show"],
		summary: "",
		hidden: false,
		usage: "session show <session> [--all-projects] [--transcript] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["session", "terminate"],
		summary: "",
		hidden: false,
		usage: "session terminate <id> [--force] [--reason <text>] [--json]",
		effects: ["write-local", "destructive"],
	}),
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["session", "remove"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
