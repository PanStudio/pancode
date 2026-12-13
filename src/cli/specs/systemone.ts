// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["systemone"],
	summary: "System One decisions: choose and check an engine (experimental)",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["systemone", "check"],
		summary: "",
		hidden: false,
		usage: "systemone check <engine> --live",
	}),
	defineCommandSpec({
		path: ["systemone", "off"],
		summary: "",
		hidden: false,
		usage: "systemone off [--scope user|project]",
	}),
	defineCommandSpec({
		path: ["systemone", "status"],
		summary: "",
		hidden: false,
		usage: "systemone status",
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["systemone", "use"],
		summary: "",
		hidden: false,
		usage: "systemone use <route>[,<route>...] [--scope user|project]",
	}),
] as const;
