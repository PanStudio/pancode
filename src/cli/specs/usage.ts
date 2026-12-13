// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["usage"],
	summary: "cross-session usage facts and opportunities (experimental)",
	hidden: false,
	usage: "usage [report] [--repo <path>] [--days <n>] [--json]",
	effects: ["read"],
	defaultAction: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["usage", "report"],
		summary: "",
		hidden: false,
		usage: "usage report [--repo <path>] [--days <n>] [--json]",
	}),
] as const;
