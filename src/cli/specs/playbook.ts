// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["playbook"],
	summary: "list, author, validate, and graph playbooks",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["playbook", "commands"],
		summary: "draft a commented playbook command registry from declared project entries",
		hidden: false,
		usage: "playbook commands init [--json]",
	}),
	defineCommandSpec({
		path: ["playbook", "commands", "init"],
		summary: "draft a commented playbook command registry from declared project entries",
		hidden: false,
		usage: "playbook commands init [--json]",
	}),
	defineCommandSpec({
		path: ["playbook", "graph"],
		summary: "print a playbook's compiled waves, loops, scopes, and write boundaries",
		hidden: false,
		usage: "playbook graph <name> [--var key=value ...] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["playbook", "list"],
		summary: "list built-in, plugin, user and project playbooks with validation status",
		hidden: false,
		usage: "playbook list [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["playbook", "new"],
		summary: "copy a built-in playbook into .pancode/playbooks/",
		hidden: false,
		usage: "playbook new <name> --from <builtin> [--json]",
	}),
	defineCommandSpec({
		path: ["playbook", "validate"],
		summary: "run a playbook's execution preflight without side effects",
		hidden: false,
		usage: "playbook validate <name> [--var key=value ...] [--json]",
		effects: ["read"],
	}),
] as const;
