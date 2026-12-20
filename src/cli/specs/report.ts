// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["report"],
	summary: "preview, then send a report to the maintainers",
	hidden: false,
	usage:
		"report [bug|feature|question] [--title <t>] [--body-file <f> | -] [--session <id> | --last] [--bundle none|mechanics [--consent debug|dataset] [--transcript [N]] [--with-tool-output] [--anonymize-models]] [--credit] [--dry-run] [--yes] [--json] [--on-duplicate comment|new|stop] [--reply-check]",
	effects: ["read", "write-local", "network"],
});

/** Nested leaves, each dispatched inside `report`. */
export const leaves = [
	defineCommandSpec({
		path: ["report", "sweep"],
		summary: "delete this machine's expired report bundles",
		hidden: false,
		usage: "report sweep [--json]",
	}),
	defineCommandSpec({
		path: ["report", "forget"],
		summary: "",
		hidden: false,
		usage: "report forget <id>",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["report", "security"],
		summary: "",
		hidden: false,
		usage: "report security",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["report", "selftest"],
		summary: "",
		hidden: false,
		usage:
			"report selftest [--session <id>] [--consent debug|dataset] [--transcript [N]] [--with-tool-output] [--anonymize-models]",
		effects: ["read", "write-local"],
	}),
	defineCommandSpec({
		path: ["report", "send"],
		summary: "",
		hidden: false,
		usage: "report send <id...> | --all [--yes] [--dry-run] [--json] [--on-duplicate comment|new|stop] [--reply-check]",
	}),
	defineCommandSpec({
		path: ["report", "show"],
		summary: "",
		hidden: false,
		usage: "report show <id> [--bundle]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["report", "status"],
		summary: "",
		hidden: false,
		usage: "report status [--refresh] [--json]",
		effects: ["read"],
	}),
] as const;
