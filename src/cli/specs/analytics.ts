// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["analytics"],
	summary: "inspect or opt in to product analytics (off by default)",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["analytics", "status"],
		summary: "show saved consent and overrides",
		hidden: false,
		effects: ["read"],
	}),
	defineCommandSpec({ path: ["analytics", "preview"], summary: "preview all three receipts locally", hidden: false }),
	defineCommandSpec({ path: ["analytics", "on"], summary: "opt in to product analytics", hidden: false }),
	defineCommandSpec({
		path: ["analytics", "off"],
		summary: "turn off product analytics and clear its data",
		hidden: false,
	}),
];
