// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["verifiers"],
	summary: "discover, inspect, author, validate, edit, baseline, or dry-run project checks",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["verifiers", "add"],
		summary: "",
		hidden: false,
		usage: "verifiers add --id <id> --description <text> --command <json-argv> [fields] [--yes]",
	}),
	defineCommandSpec({
		path: ["verifiers", "author"],
		summary: "",
		hidden: false,
		usage: "verifiers author [--exclude <id>] [--rename <old>=<new>] [--dry-run <id>] [--yes]",
	}),
	defineCommandSpec({
		path: ["verifiers", "baseline"],
		summary: "",
		hidden: false,
		usage: "verifiers baseline <id> [--json]",
	}),
	defineCommandSpec({
		path: ["verifiers", "discover"],
		summary: "",
		hidden: false,
		usage: "verifiers discover [--json]",
	}),
	defineCommandSpec({
		path: ["verifiers", "dry-run"],
		summary: "",
		hidden: false,
		usage: "verifiers dry-run <id> [--json]",
	}),
	defineCommandSpec({
		path: ["verifiers", "edit"],
		summary: "",
		hidden: false,
		usage: "verifiers edit <id> [--description <text>] [--command <json-argv>] [fields] [--yes]",
	}),
	defineCommandSpec({
		path: ["verifiers", "inspect"],
		summary: "",
		hidden: false,
		usage: "verifiers inspect --json",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["verifiers", "remove"],
		summary: "",
		hidden: false,
		usage: "verifiers remove <id> [--yes]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["verifiers", "rename"],
		summary: "",
		hidden: false,
		usage: "verifiers rename <old> <new> [--yes]",
	}),
	defineCommandSpec({
		path: ["verifiers", "validate"],
		summary: "",
		hidden: false,
		usage: "verifiers validate [--json]",
		effects: ["read"],
	}),
] as const;

const FIELD_FLAGS = [
	{ name: "--check-cwd", value: "path" },
	{ name: "--timeout", value: "duration" },
	{ name: "--tags", value: "string" },
	{ name: "--kind", value: ["command", "numeric-compare", "perf-budget", "reproduce", "browser"] },
	{ name: "--reference", value: "path" },
	{ name: "--tolerance", value: "string" },
	{ name: "--budget", value: "duration" },
	{ name: "--budget-relative", value: "number" },
	{ name: "--baseline", value: "path" },
	{ name: "--input", value: "string", repeatable: true },
	{ name: "--compare", value: ["twice"] },
	{ name: "--environment", value: ["worktree", "copy"] },
	{ name: "--seed", value: "string" },
	{ name: "--units", value: "string" },
	{ name: "--shapes", value: "string" },
	{ name: "--url", value: "string" },
	{ name: "--ready", value: "string" },
	{ name: "--steps", value: "path" },
	{ name: "--assert", value: "string" },
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["verifiers", "add"], flags: FIELD_FLAGS },
	{ path: ["verifiers", "edit"], flags: FIELD_FLAGS },
];
