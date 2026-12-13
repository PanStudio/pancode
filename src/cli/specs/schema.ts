// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["schema"],
	summary: "print the JSON Schema of a machine-readable document (run-result, run-events, task, help, fleet-result)",
	hidden: false,
	usage: "schema <name>",
	effects: ["read"],
	outputs: [{ format: "json" }],
	source: "spec",
});

/** The schema names `schema <name>` prints, each shipped as `schemas/<name>.json`. */
export const SCHEMA_NAMES = ["run-result", "run-events", "task", "help", "fleet-result"] as const;
