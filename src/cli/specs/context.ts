// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["context"],
	summary: "show project context status (PANCODE.md, preload, codemap)",
	hidden: false,
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["context", "index"],
		summary: "build the codemap index without model calls",
		hidden: false,
		usage: "context index [--json]",
	}),
	defineCommandSpec({
		path: ["context", "init"],
		summary: "explore the repo and bootstrap PANCODE.md and codemap",
		hidden: false,
		usage:
			"context init [--preview] [--heuristic] [--json] [--adopt] [--global] [--propose|--apply|--rewrite] [--depth quick|standard|deep] [--connection <id> [--model <id>] [--thinking <level>]] [--verify [--apply]] [--accept [<proposal path or id>]]",
		effects: ["read", "write-local", "network", "model"],
	}),
	defineCommandSpec({
		path: ["context", "map"],
		summary: "create a native interactive HTML codebase map",
		hidden: false,
		usage: "context map [--out <path>] [--json]",
	}),
	defineCommandSpec({
		path: ["context", "refresh"],
		summary: "re-index the codemap and optionally update the Markdown wiki",
		hidden: false,
		usage: "context refresh [--wiki]",
	}),
	defineCommandSpec({
		path: ["context", "replay"],
		summary: "compare working-set policies over PanCode ledgers",
		hidden: false,
		usage: "context replay (--sessions <path>... | --synthetic <corpus>...) [options]",
	}),
	defineCommandSpec({
		path: ["context", "reset"],
		summary: "clear accumulated project context artifacts",
		hidden: false,
		usage: "context reset [--all] [--yes]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["context", "wiki"],
		summary: "generate or inspect the agent-authored Markdown wiki",
		hidden: false,
		usage:
			"context wiki [--update|--retry-pending] [--replan] [--status] [--depth auto|simple|medium|detailed] [--pages <path,path>] [--connection <id>] [--model <id>] [--thinking off|low|medium|high]",
		effects: ["read", "write-local", "network", "model"],
	}),
	defineCommandSpec({
		path: ["context", "working-set"],
		summary: "inspect one session's working-set fold and path index, or verify its attempt receipts",
		hidden: false,
		usage: "context working-set (--session | --verify) <id|path>",
	}),
] as const;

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
