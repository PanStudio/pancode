// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["doctor"],
	summary: "diagnose state; --fix creates or repairs it",
	hidden: false,
	usage: "doctor [--fix [--yes]] [--json] [--verbose] [--deep [--tools-timeout <duration>]]",
	effects: ["read", "write-local", "network"],
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["doctor"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
