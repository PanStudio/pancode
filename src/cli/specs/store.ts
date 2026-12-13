// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["store"],
	summary: "inspect, verify and manage this project's store",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["store", "adopt"],
		summary: "",
		hidden: false,
		usage: "store adopt [<projectKey>] [--json]",
	}),
	defineCommandSpec({
		path: ["store", "get"],
		summary: "",
		hidden: false,
		usage: "store get <tag>:<blob> [--to <path>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "history"],
		summary: "",
		hidden: false,
		usage: "store history <tag>:<blob> [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "locks"],
		summary: "",
		hidden: false,
		usage: "store locks [--json]",
	}),
	defineCommandSpec({
		path: ["store", "locks", "break"],
		summary: "",
		hidden: false,
		usage: "store locks break <id> --yes [--json]",
	}),
	defineCommandSpec({
		path: ["store", "list"],
		summary: "",
		hidden: false,
		usage: "store list <tag> [pattern] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "login"],
		summary: "",
		hidden: false,
		usage: "store login",
		effects: ["read", "write-local", "network"],
	}),
	defineCommandSpec({
		path: ["store", "logout"],
		summary: "",
		hidden: false,
		usage: "store logout",
	}),
	defineCommandSpec({
		path: ["store", "put"],
		summary: "",
		hidden: false,
		usage: "store put <tag> <file> [--blob <name>] [--note <text>] [--link] [--json]",
	}),
	defineCommandSpec({
		path: ["store", "reclaim"],
		summary: "",
		hidden: false,
		usage: "store reclaim [--yes] [--json]",
	}),
	defineCommandSpec({
		path: ["store", "remove"],
		summary: "",
		hidden: false,
		usage: "store remove <tag>:<blob> --yes [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["store", "remove-tag"],
		summary: "",
		hidden: false,
		usage: "store remove-tag <tag> --yes [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["store", "stat"],
		summary: "",
		hidden: false,
		usage: "store stat <tag>:<blob> [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "tags"],
		summary: "",
		hidden: false,
		usage: "store tags [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["store", "usage"],
		summary: "",
		hidden: false,
		usage: "store usage [tag] [--json]",
	}),
	defineCommandSpec({
		path: ["store", "verify"],
		summary: "",
		hidden: false,
		usage: "store verify <tag> [pattern] [--hash-large] [--record-unrecorded] [--json]",
	}),
	defineCommandSpec({
		path: ["store", "where"],
		summary: "",
		hidden: false,
		usage: "store where [--json]",
		effects: ["read"],
	}),
] as const;
