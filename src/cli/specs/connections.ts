// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["connections"],
	summary: "list configured connections, health, auth, and capabilities",
	hidden: false,
	usage: "connections [--json] [--probe [--reasoning] [--tools [--tools-timeout <duration>]]] [--connection <id>]",
	effects: ["read", "write-local", "network", "model"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["connections", "convert"],
		summary: "",
		hidden: false,
		usage: "connections convert <id> --runtime <runtimeId>",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["connections", "remove"],
		summary: "",
		hidden: false,
		usage: "connections remove <id>",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["connections", "rename"],
		summary: "",
		hidden: false,
		usage: "connections rename <old> <new>",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["connections", "use"],
		summary: "",
		hidden: false,
		usage: "connections use <id> [--model <id>]",
		effects: ["read", "write-local"],
	}),
] as const;
