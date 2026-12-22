// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual } from "node:assert/strict";
import { it } from "node:test";
import type { Interview } from "@pancode/sdk/extension";
import { runParkedInterview } from "../../src/tools/extension-interview.js";

it("records the checkpoints a parked extension interview reached", async () => {
	const interview: Interview = {
		id: "gate",
		title: "Gates",
		step: {
			key: "gate.one",
			questions: [
				{
					id: "choice",
					label: "Approve the plan?",
					kind: "single",
					checkpoint: "plan-introduction",
					options: [{ value: "approve", label: "Approve" }],
				},
			],
		},
	};
	const parked = await runParkedInterview(
		{ ask: async () => ({ answers: [{ question: "Approve the plan?", answer: "Approve", options: ["Approve"] }] }) },
		interview,
		{ extensionId: "desk", title: "Desk" },
		async () => ({ done: true, text: "sealed" }),
	);
	deepStrictEqual(parked.checkpoints, ["plan-introduction"]);
});
