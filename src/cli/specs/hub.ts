// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { HUB_DOMAINS } from "../../core/views/hub-words.js";
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["hub"],
	summary: "search, install, update, import, inspect, and manage skills, plugins, and extensions",
	hidden: false,
});

/** Every hub leaf in the order `pancode hub --help` lists them; that list, `--help --all` and `help --json` read these. */
export const leaves = [
	defineCommandSpec({
		path: ["hub", "search"],
		summary: "search or browse the package catalog",
		hidden: false,
		usage:
			"hub search [query] [--kind skill|plugin|extension] [--domain <domain>] [--lineage native|curated|synthesized|community] [--provides skill|agent|prompt|playbook] [--user|--project] [--from <index.yaml>] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "list"],
		summary: "list installed package copies",
		hidden: false,
		usage: "hub list [--kind skill|plugin|extension] [--user|--project] [--all] [--from <index.yaml>] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "inspect"],
		summary: "show one package's contents, partner, and review facts",
		hidden: false,
		usage: "hub inspect <path|kind:name|name> [--user|--project] [--from <index.yaml>] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "components"],
		summary: "list discovered skills, agents, prompts, and playbooks with owner and invocation",
		hidden: false,
		usage:
			"hub components [query] [--kind skill|agent|prompt|playbook] [--source core|package|user|project|compat] [--all] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "inventory"],
		summary: "report skill admission or print the bounded, body-free JSON inventory",
		hidden: false,
		usage: "hub inventory [--all] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "install"],
		summary: "",
		hidden: false,
		usage: "hub install <path|kind:name|name> [--user|--project] [--from <index.yaml>] [--force] [--dry-run] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "update"],
		summary: "",
		hidden: false,
		usage: "hub update <kind:name|name>|--all [--user|--project] [--from <index.yaml>] [--force] [--dry-run] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "enable"],
		summary: "",
		hidden: false,
		usage: "hub enable <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "disable"],
		summary: "",
		hidden: false,
		usage: "hub disable <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "remove"],
		summary: "",
		hidden: false,
		usage: "hub remove <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "import"],
		summary: "review and import a plugin or a bare skill from a local directory or a GitHub tree URL",
		hidden: false,
		usage: "hub import <path|github-tree-url> [--user|--project] [--format claude|codex] [--dry-run] [--json] [--yes]",
	}),
	defineCommandSpec({
		path: ["hub", "register"],
		summary: "",
		hidden: false,
		usage: "hub register <path> [--user|--project] [--from <index.yaml>] [--force] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "drift"],
		summary: "verify installed copies against their recorded digests and sources",
		hidden: false,
		usage: "hub drift [kind:name|name] [--user|--project] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "validate"],
		summary: "",
		hidden: false,
		usage: "hub validate <package-path|skill-dir|SKILL.md> [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "package"],
		summary: "",
		hidden: false,
		usage: "hub package <skill-dir> [--force] [--dry-run] [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "refresh"],
		summary: "fetch the signed hub index and keep it only when its signatures verify",
		hidden: false,
		usage: "hub refresh [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "status"],
		summary: "show the kept hub index, its sequences, expiry and revocations",
		hidden: false,
		usage: "hub status [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "remote", "confirm"],
		summary: "",
		hidden: false,
		usage: "hub remote confirm <url> [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "sync"],
		summary: "",
		hidden: false,
		usage: "hub sync [--json]",
	}),
	defineCommandSpec({
		path: ["hub", "push"],
		summary: "",
		hidden: false,
		usage: "hub push [--json]",
	}),
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["hub", "search"], flags: [{ name: "--domain", value: HUB_DOMAINS }] },
	{ path: ["hub", "register"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "install"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "update"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "package"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "import"], flags: [{ name: "--format", value: ["claude", "claude-code", "codex"] }] },
];
