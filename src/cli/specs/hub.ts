// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { HUB_DOMAINS } from "../../core/views/hub-words.js";
import { type CommandSpec, defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["hub"],
	summary: "search, install, update, import, inspect, and manage skills, plugins, and extensions",
	hidden: false,
});

const leaf = (
	path: readonly [string, ...string[]],
	usage: string,
	summary = "",
	effects?: CommandSpec["effects"],
) => defineCommandSpec({ path, summary, hidden: false, usage, ...(effects !== undefined ? { effects } : {}) });

/** Every hub leaf in the order `pancode hub --help` lists them; that list, `--help --all` and `help --json` read these. */
export const leaves = [
	leaf(
		["hub", "search"],
		"hub search [query] [--kind skill|plugin|extension] [--domain <domain>] [--lineage native|curated|synthesized|community] [--provides skill|agent|prompt|playbook|mcp] [--user|--project] [--from <index.yaml>] [--json]",
		"search or browse the package catalog",
		["read", "write-local", "network"],
	),
	leaf(
		["hub", "list"],
		"hub list [--kind skill|plugin|extension] [--user|--project] [--all] [--from <index.yaml>] [--json]",
		"list installed package copies",
		["read"],
	),
	leaf(
		["hub", "inspect"],
		"hub inspect <path|kind:name|name> [--user|--project] [--from <index.yaml>] [--json]",
		"show one package's contents, partner, and review facts",
		["read"],
	),
	leaf(
		["hub", "components"],
		"hub components [query] [--kind skill|agent|prompt|playbook] [--source core|package|user|project|compat] [--all] [--json]",
		"list discovered skills, agents, prompts, and playbooks with owner and invocation",
		["read"],
	),
	leaf(
		["hub", "inventory"],
		"hub inventory [--all] [--json]",
		"report skill admission or print the bounded, body-free JSON inventory",
		["read"],
	),
	leaf(
		["hub", "install"],
		"hub install <path|kind:name|name> [--user|--project] [--from <index.yaml>] [--force] [--dry-run] [--json]",
		"",
		["read", "write-local", "network"],
	),
	leaf(
		["hub", "update"],
		"hub update <kind:name|name>|--all [--user|--project] [--from <index.yaml>] [--force] [--dry-run] [--json]",
		"",
		["read", "write-local", "network"],
	),
	leaf(["hub", "enable"], "hub enable <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]"),
	leaf(["hub", "disable"], "hub disable <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]"),
	leaf(
		["hub", "remove"],
		"hub remove <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]",
		"",
		["write-local", "destructive"],
	),
	leaf(
		["hub", "import"],
		"hub import <path|github-tree-url> [--user|--project] [--format claude|codex] [--dry-run] [--json] [--yes]",
		"review and import a plugin or a bare skill from a local directory or a GitHub tree URL",
	),
	leaf(["hub", "register"], "hub register <path> [--user|--project] [--from <index.yaml>] [--force] [--json]"),
	leaf(
		["hub", "drift"],
		"hub drift [kind:name|name] [--user|--project] [--json]",
		"verify installed copies against their recorded digests and sources",
		["read"],
	),
	leaf(["hub", "validate"], "hub validate <package-path|skill-dir|SKILL.md> [--json]", "", ["read"]),
	leaf(["hub", "package"], "hub package <skill-dir> [--force] [--dry-run] [--json]"),
	leaf(
		["hub", "refresh"],
		"hub refresh [--json]",
		"fetch the signed hub index and keep it only when its signatures verify",
		["read", "write-local", "network"],
	),
	leaf(
		["hub", "status"],
		"hub status [--json]",
		"show the kept hub index, its sequences, expiry and revocations",
		["read"],
	),
	leaf(["hub", "remote", "confirm"], "hub remote confirm <url> [--json]"),
	leaf(["hub", "sync"], "hub sync [--json]", "", ["read", "write-local", "network"]),
	leaf(["hub", "push"], "hub push [--json]", "", ["read", "write-local", "network"]),
] as const;

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["hub", "search"], flags: [{ name: "--domain", value: HUB_DOMAINS }] },
	{ path: ["hub", "register"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "install"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "update"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "package"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
	{ path: ["hub", "import"], flags: [{ name: "--format", value: ["claude", "claude-code", "codex"] }] },
];
