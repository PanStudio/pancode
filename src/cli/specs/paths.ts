// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["paths"],
	summary: "print resolved config, data, state, and cache directories",
	hidden: false,
	usage: "paths [--json]",
	effects: ["read"],
});
