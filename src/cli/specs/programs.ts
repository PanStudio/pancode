// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["programs"],
	summary: "pinned external programs PanCode can drive",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["programs", "install"], flags: [{ name: "--force", aliases: ["-f"], value: "boolean" }] },
];
