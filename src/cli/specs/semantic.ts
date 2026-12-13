// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["semantic"],
	summary: "configure, qualify, manage inboxes, refresh, reembed, search, or inspect the semantic index (beta)",
	hidden: false,
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["semantic", "configure"],
		summary: "",
		hidden: false,
		usage:
			"semantic configure --connection <id> --model <id> --asset-identity <identity> [--projector-identity <identity>] [--profile <id>] [--modality text|image|audio|mixed ...] [--qualify] [--background] [--json]",
	}),
	defineCommandSpec({
		path: ["semantic", "inbox"],
		summary: "",
		hidden: false,
		usage: "semantic inbox [list] [--json]",
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "add"],
		summary: "",
		hidden: false,
		usage: "semantic inbox add <root> --id <id> [--scope project|user] [--json]",
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "list"],
		summary: "",
		hidden: false,
		usage: "semantic inbox list [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "preview"],
		summary: "",
		hidden: false,
		usage: "semantic inbox preview <root> [--json]",
	}),
	defineCommandSpec({
		path: ["semantic", "inbox", "remove"],
		summary: "",
		hidden: false,
		usage: "semantic inbox remove <id> [--json]",
		effects: ["write-local", "destructive"],
	}),
	defineCommandSpec({
		path: ["semantic", "qualify"],
		summary: "",
		hidden: false,
		usage: "semantic qualify [--json]",
	}),
	defineCommandSpec({
		path: ["semantic", "reembed"],
		summary: "",
		hidden: false,
		usage: "semantic reembed --profile <id> [--from <old-profile-sha256>] [--json]",
	}),
	defineCommandSpec({
		path: ["semantic", "refresh"],
		summary: "",
		hidden: false,
		usage: "semantic refresh [--rebuild] [--json]",
	}),
	defineCommandSpec({
		path: ["semantic", "search"],
		summary: "",
		hidden: false,
		usage:
			"semantic search <query> [--limit <1..20>] [--kind <kind>...] [--project <id>] [--run <id>] [--since <iso>] [--until <iso>] [--media-type <mime>] [--json]",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["semantic", "status"],
		summary: "",
		hidden: false,
		usage: "semantic status [--json]",
		effects: ["read"],
	}),
] as const;
