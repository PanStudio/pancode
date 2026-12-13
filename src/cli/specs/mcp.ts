// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["mcp"],
	summary: "list, test and trust declared MCP servers",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["mcp", "add"],
		summary: "",
		hidden: false,
		usage:
			"mcp add <id> [--scope user|project] (--url <url> [--header <Name>=<key>]... | -- <command> [args...]) [--json]",
	}),
	defineCommandSpec({
		path: ["mcp", "list"],
		summary: "",
		hidden: false,
		usage: "mcp list [--refresh] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["mcp", "login"],
		summary: "",
		hidden: false,
		usage: "mcp login <id> [--client-secret] [--json]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["mcp", "logout"],
		summary: "",
		hidden: false,
		usage: "mcp logout <id> [--json]",
	}),
	defineCommandSpec({
		path: ["mcp", "remove"],
		summary: "",
		hidden: false,
		usage: "mcp remove <id> [--scope user|project] [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["mcp", "test"],
		summary: "",
		hidden: false,
		usage: "mcp test <id> [--call <tool> [--args <json>]]... [--json]",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["mcp", "trust"],
		summary: "",
		hidden: false,
		usage:
			"mcp trust <id> [--action-class <class>] [--network] [--allow <host:port>]... [--surface [--hash <sha256>]] [--skill <name|uri> [--hash <manifest digest>]] [--json]",
	}),
	defineCommandSpec({
		path: ["mcp", "untrust"],
		summary: "",
		hidden: false,
		usage: "mcp untrust <id> [--skill <name|uri>] [--json]",
	}),
] as const;
