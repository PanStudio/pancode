// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_WORKING_SET_SETTINGS } from "../../src/core/defaults.js";
import { runBootstrap } from "../../src/domains/context/bootstrap.js";
import { acceptHandbookProposal, proposalId } from "../../src/domains/context/bootstrap-proposals.js";
import { EMPTY_WORKING_SET_VIEW } from "../../src/domains/context/working-set/contract.js";
import { planEviction } from "../../src/domains/context/working-set/engine.js";
import { structuralV2Policy } from "../../src/domains/context/working-set/policies/index.js";
import type { MessageEntry, SessionEntry } from "../../src/domains/session/entries.js";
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

describe("working-set prefix pricing", () => {
	const TS = "2026-08-21T00:00:00.000Z";

	function message(turnId: string, parentTurnId: string | null, role: "user" | "assistant"): MessageEntry {
		return { kind: "message", turnId, parentTurnId, timestamp: TS, role, payload: { text: turnId } };
	}

	function failedRun(id: string, parent: string, bodyChars = 2000): SessionEntry[] {
		const args = { command: "pnpm test" };
		return [
			{
				kind: "message",
				turnId: `a-${id}`,
				parentTurnId: parent,
				timestamp: TS,
				role: "assistant",
				payload: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: args }] },
			},
			{
				kind: "message",
				turnId: id,
				parentTurnId: `a-${id}`,
				timestamp: TS,
				role: "tool_result",
				payload: {
					toolCallId: id,
					toolName: "bash",
					result: { content: [{ type: "text", text: "x".repeat(bodyChars) }] },
					isError: true,
					outcome: "error",
					blockReason: "exit 1",
				},
			},
		];
	}

	it("keeps a cheap stale unit whose eviction would re-write a long cached span, unless the fit is forced", () => {
		const history: SessionEntry[] = [];
		let parent = "old2";
		for (let i = 0; i < 20; i += 1) {
			const turn = message(`h${i}`, parent, i % 2 === 0 ? "user" : "assistant");
			turn.payload = { text: "y".repeat(2000) };
			history.push(turn);
			parent = turn.turnId;
		}
		const entries = [
			message("u1", null, "user"),
			...failedRun("old1", "u1", 1200),
			...failedRun("old2", "old1", 1200),
			...history,
			...failedRun("new1", parent),
			...failedRun("new2", "new1"),
		];
		const input = {
			entries,
			view: EMPTY_WORKING_SET_VIEW,
			cwd: "/repo",
			settings: { ...DEFAULT_WORKING_SET_SETTINGS, protectLastTurns: 1, protectLastSteps: 1 },
			pressure: { tokens: 90_000, contextWindow: 100_000, threshold: 0.8, target: 0.6 },
			estimateTokens: (entry: SessionEntry) => Math.ceil(JSON.stringify(entry).length / 4),
		};
		const priced = planEviction(structuralV2Policy, input);
		ok(priced);
		deepStrictEqual(
			priced.items.map((item) => item.ref.entry),
			["new1"],
		);
		const forced = planEviction(structuralV2Policy, { ...input, pressure: { ...input.pressure, forced: true } });
		ok(forced);
		deepStrictEqual(forced.items.map((item) => item.ref.entry).sort(), ["new1", "old1", "old2"]);
	});
});
