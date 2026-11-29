// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["session"],
	summary: "list, attach, inspect, export, list prompts, fork, compact, rename, remove or terminate sessions",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["session", "remove"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
