// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["routes"],
	summary: "inspect, edit, explain, and plan model-role routes across scopes",
	hidden: false,
	usage: "routes [--why <role>] [--json]",
});

export const leaves = [
	defineCommandSpec({
		path: ["routes", "clear"],
		summary: "clear one role's route at a scope",
		hidden: false,
		usage: "routes clear <role> [--scope user|project|local] [--json]",
	}),
	defineCommandSpec({
		path: ["routes", "plan"],
		summary: "compute or apply the default route table for configured connections",
		hidden: false,
		usage: "routes plan [--apply] [--scope user|project|local] [--json]",
	}),
	defineCommandSpec({
		path: ["routes", "set"],
		summary: "set one role's route targets, hosts, or order at a scope",
		hidden: false,
		usage:
			"routes set <role> <target>... [--host <h>...] [--order listed|measured] [--scope user|project|local] [--json]",
	}),
	defineCommandSpec({
		path: ["routes", "use"],
		summary: "activate a named route set at a scope",
		hidden: false,
		usage: "routes use <set> [--scope user|project|local] [--json]",
	}),
] as const;
