// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec, type LeafFlagsSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["interop"],
	summary: "detected external coding agents and how far each one is wired",
	hidden: false,
});

export const leafFlags: ReadonlyArray<LeafFlagsSpec> = [
	{ path: ["interop", "adopt"], flags: [{ name: "--yes", aliases: ["-y"], value: "boolean" }] },
];
