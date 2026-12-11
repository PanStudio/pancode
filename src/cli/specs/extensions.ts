// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["extensions"],
	summary: "author, discover, validate, test, run, and configure extensions",
	hidden: false,
});

/** Every extensions leaf in the order `pancode extensions --help` lists them; `--help --all` and `help --json` read these. */
export const leaves = [
	defineCommandSpec({
		path: ["extensions", "init"],
		summary: "scaffold a new extension directory",
		hidden: false,
		usage: "extensions init <id> [--template status|hook|panel|tool|workspace] [--out <path>]",
	}),
	defineCommandSpec({
		path: ["extensions", "discover"],
		summary: "scan a package directory or its children for extension manifests",
		hidden: false,
		usage: "extensions discover <path> [--json]",
	}),
	defineCommandSpec({
		path: ["extensions", "validate"],
		summary: "run an extension's startup registration check",
		hidden: false,
		usage: "extensions validate <path> [--json]",
	}),
	defineCommandSpec({
		path: ["extensions", "test"],
		summary: "run an extension package's tests",
		hidden: false,
		usage: "extensions test <path>",
	}),
	defineCommandSpec({
		path: ["extensions", "run"],
		summary: "invoke an installed extension's operator command",
		hidden: false,
		usage: "extensions run <id> <command> [--json] -- [arguments]",
	}),
	defineCommandSpec({
		path: ["extensions", "services"],
		summary: "inspect or assign an extension's model and session token budget",
		hidden: false,
		usage:
			"extensions services <id> [--model <connection>/<model> [--session-tokens <n>] | --clear] [--user|--project] [--json]",
	}),
] as const;
