// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["extensions"],
	summary: "install, list, enable, disable, or remove extension packs",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["extensions", "install"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
];
