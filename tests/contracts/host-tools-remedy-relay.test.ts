// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match } from "node:assert/strict";
import { describe, it } from "node:test";
import { hostComponentRemedyEvent } from "../../src/domains/dispatch/failure-classification.js";

describe("host tools remedy relay", () => {
	it("rewrites a relayed worker frame to the host-side install command", () => {
		const message =
			"The copilot-sdk runtime needs @github/copilot-sdk@1.0.26. Run: pancode programs install copilot-sdk. This installs a separate component at /home/u/c/copilot-sdk/1.0.26; it does not change PanCode's installation.";
		const frame = { type: "agent_end", detail: { errorMessage: message, lines: [message] }, count: 1 };
		const relayed = hostComponentRemedyEvent(frame, "loop");
		const text = JSON.stringify(relayed);
		doesNotMatch(text, /Run: pancode programs install copilot-sdk/);
		match(text, /pancode fleet hosts programs install loop copilot-sdk --yes/);
		deepStrictEqual(frame.detail.lines, [message]);
		deepStrictEqual(relayed.count, 1);
	});
});
