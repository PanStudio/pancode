// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["models"],
	summary: "list models for configured connections (and detected unconfigured local servers in attended runs)",
	hidden: false,
	usage: "models [<search>] [--connection <id>] [--json] [--offline]",
	effects: ["read", "network"],
});
