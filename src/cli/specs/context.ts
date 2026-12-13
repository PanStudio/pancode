// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["context"],
	summary: "show project context status (PANCODE.md, preload, codemap)",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["context", "init"], flags: [{ name: "--global", aliases: ["--include-global"], value: "boolean" }] },
	{ path: ["context", "reset"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
