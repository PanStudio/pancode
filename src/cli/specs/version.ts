// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["version"],
	summary: "print the PanCode version",
	hidden: false,
	usage: "version [--worker-specs | --build | --sandbox | --json]",
	effects: ["read"],
});
