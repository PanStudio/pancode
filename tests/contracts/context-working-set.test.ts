// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runBootstrap } from "../../src/domains/context/bootstrap.js";
import { acceptHandbookProposal, proposalId } from "../../src/domains/context/bootstrap-proposals.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("contracts/context lifecycle", () => {
	let isolated: IsolatedPancodeEnv;

	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-context-lifecycle-");
	});

	afterEach(() => isolated.restore());

	it("accepts a proposal byte for byte, and refuses once the handbook changed after the draft", async () => {
		const cwd = isolated.dir;
		const path = join(cwd, "PANCODE.md");
		writeFileSync(join(cwd, "index.py"), "value = 1\n");
		writeFileSync(path, "# Project\n\nAuthored notes.\n");
		let text = "";
		const io = {
			stdout: (chunk: string) => {
				text += chunk;
			},
			stderr: () => {},
		};
		const first = await runBootstrap({ cwd, proposePancodeMd: true, io });
		const proposal = first.summary.proposalPath ?? "";
		ok(text.includes(`context init --accept ${proposalId(proposal)}`), text);
		const accepted = acceptHandbookProposal(cwd, proposalId(proposal));
		strictEqual(accepted.ok, true);
		deepStrictEqual(readFileSync(path), readFileSync(proposal));

		const second = await runBootstrap({ cwd, proposePancodeMd: true });
		writeFileSync(path, "# Project\n\nEdited after the draft.\n");
		const refused = acceptHandbookProposal(cwd, second.summary.proposalPath);
		strictEqual(refused.ok, false);
		ok(!refused.ok && refused.reason.includes("PANCODE.md changed since the proposal was written"));
		strictEqual(readFileSync(path, "utf8"), "# Project\n\nEdited after the draft.\n");
	});
});
