// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["panes"],
	summary: "install or repair PanCode's pane host and files pane",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["panes", "install"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
];
