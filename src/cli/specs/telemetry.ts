// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["telemetry"],
	summary: "read session and run telemetry (each report takes --json)",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["telemetry", "quota"],
		summary: "provider quota snapshot (--json)",
		hidden: false,
		usage: "telemetry quota [--provider <id>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "health"],
		summary: "telemetry read-model health (--json)",
		hidden: false,
		usage: "telemetry health [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "runs"],
		summary: "the runs a session referenced (--json)",
		hidden: false,
		usage: "telemetry runs <session> | --session <session> [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "cache"],
		summary: "",
		hidden: false,
		usage: "telemetry cache <session> | --session <session> [--imported <install-id>] [--json]",
	}),
	defineCommandSpec({
		path: ["telemetry", "calls"],
		summary: "",
		hidden: false,
		usage:
			"telemetry calls [<session> | --session <session>] [--run <run-id>] [--role <r,..>] [--disposition <d,..>] [--turn <id,..>] [--from <iso>] [--to <iso>] [--limit <n>] [--imported <install-id>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "consent"],
		summary: "",
		hidden: false,
		usage: "telemetry consent [--project <dir>] [--revoke | --list]",
	}),
	defineCommandSpec({
		path: ["telemetry", "cost"],
		summary: "",
		hidden: false,
		usage:
			"telemetry cost <session> | --session <session> | --run <run-id> | [--repo <path>] --days <n> [--by role|model|turn] [--imported <install-id>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "doctor"],
		summary: "",
		hidden: false,
		usage: "telemetry doctor [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "explain"],
		summary: "",
		hidden: false,
		usage: "telemetry explain <ref> [--imported <install-id>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "import"],
		summary: "",
		hidden: false,
		usage: "telemetry import <archive>",
	}),
	defineCommandSpec({
		path: ["telemetry", "insights"],
		summary: "",
		hidden: false,
		usage: "telemetry insights [--project [<dir>]] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "inspect"],
		summary: "",
		hidden: false,
		usage: "telemetry inspect <session> | --session <session> | --run <run-id> [--imported <install-id>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "prune"],
		summary: "",
		hidden: false,
		usage: "telemetry prune [--apply] [--days N] [--max-gib N] [--research-days N] [--research-max-gib N]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["telemetry", "share"],
		summary: "",
		hidden: false,
		usage:
			"telemetry share [--session <id>]... [--run <id>]... [--process <id>]... [--repo <path>] [--since <iso>] [--until <iso>] [--live] [--profile content-free|report|structural|research] [--out <file>] [--dry-run]",
	}),
	defineCommandSpec({
		path: ["telemetry", "timeline"],
		summary: "",
		hidden: false,
		usage:
			"telemetry timeline <session> | --session <session> [--from <iso> --to <iso>] [--imported <install-id>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "surfaces"],
		summary: "",
		hidden: false,
		usage: "telemetry surfaces [<session> | --session <id>] [--json]",
	}),
	defineCommandSpec({
		path: ["telemetry", "tokens"],
		summary: "",
		hidden: false,
		usage: "telemetry tokens <session> | --session <id> [--by-source] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["telemetry", "verify"],
		summary: "",
		hidden: false,
		usage: "telemetry verify <session | scope-dir | archive> | --run <run-id> [--imported <install-id>] [--json]",
	}),
	defineCommandSpec({
		path: ["telemetry", "why-stopped"],
		summary: "",
		hidden: false,
		usage: "telemetry why-stopped <session> | --session <session> [--imported <install-id>] [--json]",
		effects: ["read"],
	}),
] as const;
