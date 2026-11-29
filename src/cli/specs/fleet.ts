// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["fleet"],
	summary: "run playbooks on the fleet; inspect, verify, land, stop, or cancel runs; admission control",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{
		path: ["fleet", "land"],
		flags: [
			{ name: "--yes", value: "boolean" },
			{ name: "--squash", value: "boolean", conflicts: ["--discard"] },
			{ name: "--message", value: "string", conflicts: ["--discard"] },
			{ name: "--keep", value: "boolean", conflicts: ["--discard"] },
			{ name: "--discard", value: "boolean", conflicts: ["--squash", "--message", "--keep", "--json"] },
			{ name: "--plan", value: "string" },
			{ name: "--json", value: "boolean", conflicts: ["--discard"] },
		],
	},
];
