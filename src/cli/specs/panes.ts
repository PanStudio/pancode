// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["panes"],
	summary: "repair PanCode's pane host (herdr) or print PanCode's theme as a herdr block",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["panes", "install"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
];
