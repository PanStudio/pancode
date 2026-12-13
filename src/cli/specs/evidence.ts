// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["evidence"],
	summary: "list runs or inspect one run's sealed evidence",
	hidden: false,
});

export const leaves = [
	defineCommandSpec({
		path: ["evidence", "inspect"],
		summary: "",
		hidden: false,
		usage: "evidence inspect <runId> [--json] [--exit-code]",
		effects: ["read"],
		exit: { codes: [0, 1, 2], exitCodeMap: { sealed: 0, failedSeal: 1, unsettled: 1 } },
	}),
	defineCommandSpec({
		path: ["evidence", "list"],
		summary: "",
		hidden: false,
		usage: "evidence list [--json]",
		effects: ["read"],
	}),
] as const;
