// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["help"],
	summary: "print a command's help; --json prints the machine-readable command manifest",
	hidden: false,
	usage: "help [<command> [<subcommand>...]] [--all] [--json] [--topics]",
	effects: ["read"],
	outputs: [{ format: "text" }, { format: "json", schema: "help" }],
	source: "spec",
});
