// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["memory"],
	summary: "list, propose, promote, approve, reject, forget, undo, log, or consolidate memory",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["memory", "approve"],
		summary: "",
		hidden: false,
		usage: "memory approve <memoryId>",
	}),
	defineCommandSpec({
		path: ["memory", "consolidate"],
		summary: "",
		hidden: false,
		usage: "memory consolidate [--distill] [--json]",
	}),
	defineCommandSpec({
		path: ["memory", "forget"],
		summary: "",
		hidden: false,
		usage: 'memory forget <id...> [--purge] [--after <duration>] [--into "<text>"] [--reason <text>] [--json]',
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["memory", "list"],
		summary: "",
		hidden: false,
		usage: "memory list [--approved-by operator|guardian] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["memory", "log"],
		summary: "",
		hidden: false,
		usage: "memory log [--json]",
	}),
	defineCommandSpec({
		path: ["memory", "promote"],
		summary: "",
		hidden: false,
		usage: "memory promote --from-handoff <path> [--entry <id>...] --scope <scope> [scope options]",
	}),
	defineCommandSpec({
		path: ["memory", "propose"],
		summary: "",
		hidden: false,
		usage: "memory propose --from-evidence <runId> [scope options] | --from-claim <claim-id-prefix>",
	}),
	defineCommandSpec({
		path: ["memory", "reject"],
		summary: "",
		hidden: false,
		usage: "memory reject <memoryId>",
	}),
	defineCommandSpec({
		path: ["memory", "scratchpad", "clear"],
		summary: "",
		hidden: false,
		usage: "memory scratchpad clear [--id <id> | --key <key> | --yes] [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["memory", "scratchpad", "export"],
		summary: "",
		hidden: false,
		usage: "memory scratchpad export",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["memory", "scratchpad", "list"],
		summary: "",
		hidden: false,
		usage: "memory scratchpad list [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["memory", "undo"],
		summary: "",
		hidden: false,
		usage: "memory undo <decisionId> [--json]",
	}),
] as const;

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
	{ path: ["memory", "scratchpad", "list"], flags: [{ name: "--json", value: "boolean" }] },
	{
		path: ["memory", "scratchpad", "clear"],
		flags: [
			{ name: "--id", value: "string", conflicts: ["--key"] },
			{ name: "--key", value: "string", conflicts: ["--id"] },
			{ name: "--yes", value: "boolean" },
			{ name: "--json", value: "boolean" },
		],
	},
];
