// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type CommandSpec, defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["extensions"],
	summary: "author, discover, validate, test, run, and configure extensions",
	hidden: false,
});

const leaf = (
	path: readonly [string, ...string[]],
	usage: string,
	summary: string,
	effects?: CommandSpec["effects"],
) => defineCommandSpec({ path, summary, hidden: false, usage, ...(effects !== undefined ? { effects } : {}) });

/** Every extensions leaf in the order `pancode extensions --help` lists them; `--help --all` and `help --json` read these. */
export const leaves = [
	leaf(
		["extensions", "init"],
		"extensions init <id> [--template status|hook|panel|tool|workspace] [--out <path>]",
		"scaffold a new extension directory",
	),
	leaf(
		["extensions", "discover"],
		"extensions discover <path> [--json]",
		"scan a package directory or its children for extension manifests",
	),
	leaf(
		["extensions", "validate"],
		"extensions validate <path> [--json]",
		"run an extension's startup registration check",
		["read"],
	),
	leaf(
		["extensions", "test"],
		"extensions test <path>",
		"run an extension package's tests",
		["read", "write-local", "network"],
	),
	leaf(
		["extensions", "run"],
		"extensions run <id> <command> [--json] -- [arguments]",
		"invoke an installed extension's operator command",
	),
	leaf(
		["extensions", "services"],
		"extensions services <id> [--model <connection>/<model> [--session-tokens <n>] | --clear] [--user|--project] [--json]",
		"inspect or assign an extension's model and session token budget",
	),
] as const;
