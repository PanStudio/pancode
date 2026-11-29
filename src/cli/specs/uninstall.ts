// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["uninstall"],
	summary: "remove PanCode: its state, settings and launcher",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["uninstall"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
