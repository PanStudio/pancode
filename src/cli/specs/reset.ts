// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["reset"],
	summary: "recover or wipe PanCode state",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["reset"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
