// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AgentLedger,
	AgentLedgerError,
	checkGraphEdit,
	hostLedger,
	reviseCollectiveGraph,
	writesWiden,
} from "../../src/domains/agentives/index.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

function must<T>(value: T | undefined | null, label = "value"): T {
	assert.ok(value !== undefined && value !== null, `expected ${label} to be defined`);
	return value;
}

function openBody(audience: "all" | "slot" = "all") {
	return {
		kind: "collective.open" as const,
		form: audience === "slot" ? ("competitors" as const) : ("peers" as const),
		audience,
		carry: "none" as const,
		failure: "stop" as const,
		settle: { kind: "all" as const },
		limits: { workers: 3, writers: 2 },
		origin: "r3:test",
		isolation: "unenforced" as const,
	};
}

function reviseBody(partial: {
	add?: Array<{ task: string; def: { title: string; dependsOn: string[]; writes: string[]; brief: string } }>;
	revise?: Array<{
		task: string;
		base: number;
		def: { title: string; dependsOn: string[]; writes: string[]; brief: string };
		onRunning?: "refuse" | "restart";
	}>;
	rewire?: Array<{ task: string; base: number; dependsOn: string[] }>;
	cancel?: string[];
}) {
	return {
		kind: "graph.revise" as const,
		add: partial.add ?? [],
		revise: (partial.revise ?? []).map((item) => ({ ...item, onRunning: item.onRunning ?? ("refuse" as const) })),
		rewire: partial.rewire ?? [],
		cancel: partial.cancel ?? [],
	};
}

function joinBody(member: string, attempt: string, run: string, agent = "coder") {
	return {
		kind: "member.join" as const,
		member,
		attempt,
		agent,
		role: "worker",
		run,
		host: "local",
		route: { connection: "default", model: "test-model" },
		capabilities: {
			hostFacts: true,
			readBoard: true,
			propose: true,
			peerData: true,
			directive: false,
			abort: true,
		},
	};
}

function kernelBoard(ledger: AgentLedger) {
	function record(body: Parameters<AgentLedger["record"]>[0]["body"], task?: string) {
		return ledger.record({ collective: "c1", body, ...(task ? { task } : {}) });
	}
	return {
		record,
		view: () => must(ledger.collective("c1"), "collective c1"),
		close: () => record({ kind: "collective.close", outcome: "succeeded", manifest: DIGEST_A }),
	};
}

describe("R3 kernel graph edit invariants (spec 5.2)", () => {
	it("checks sandbox widening accurately across paths, root '.', and read-only []", () => {
		assert.equal(writesWiden([], ["src/a"]), true);
		assert.equal(writesWiden([], []), false);
		assert.equal(writesWiden(["src/a"], ["src/a/sub"]), false);
		assert.equal(writesWiden(["src/a"], ["src/a"]), false);
		assert.equal(writesWiden(["src/a"], []), false);
		assert.equal(writesWiden(["src/a"], ["src/a", "src/b"]), true);
		assert.equal(writesWiden(["src/a"], ["src"]), true);
		assert.equal(writesWiden(["src/a"], ["."]), true);
		assert.equal(writesWiden(["."], ["src/a"]), false);
	});

	it("enforces whole-edit refusal for cycles, missing deps, stale rev, terminal cancel, live sandbox widening, and closed collective", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-r3-kernel-");
		const ledger = await AgentLedger.open({ ledger: "r3-kernel", owned: () => true });
		const { record, view, close } = kernelBoard(ledger);
		const opened = record(openBody("all"));
		assert.equal(opened.id, "e1");
		record(
			reviseBody({
				add: [
					{ task: "t1", def: { title: "step a", dependsOn: [], writes: ["src/a"], brief: DIGEST_A } },
					{ task: "t2", def: { title: "step b", dependsOn: ["t1"], writes: ["src/b"], brief: DIGEST_B } },
				],
			}),
		);
		// Start t1 so it is running (live).
		record({ kind: "task.assign", member: "m1", attempt: "a1" }, "t1");
		record(joinBody("m1", "a1", "r1"), "t1");

		const running = view();
		function expectRefused(edit: Parameters<typeof reviseBody>[0], reason: RegExp) {
			assert.match(checkGraphEdit(running, reviseBody(edit)) ?? "", reason);
		}
		const add = (title: string, dependsOn: string[]) => ({
			task: "t3",
			def: { title, dependsOn, writes: [], brief: DIGEST_C },
		});
		const reviseA = (title: string, writes: string[], onRunning: "restart" | "refuse") => ({
			task: "t1",
			base: 1,
			def: { title, dependsOn: [], writes, brief: DIGEST_A },
			onRunning,
		});
		expectRefused(
			{ add: [add("valid add", [])], revise: [reviseA("step a wider", ["src/a", "src/other"], "restart")] },
			/cannot widen the sandbox/,
		);
		expectRefused({ revise: [reviseA("step a narrowed", ["src/a/sub"], "refuse")] }, /has a started attempt/);
		expectRefused(
			{
				revise: [
					{ task: "t2", base: 9, def: { title: "step b v2", dependsOn: ["t1"], writes: ["src/b"], brief: DIGEST_B } },
				],
			},
			/revision 1; the edit was made against revision 9/,
		);
		expectRefused({ add: [add("c", ["t2"])], rewire: [{ task: "t2", base: 1, dependsOn: ["t3"] }] }, /cycle/);
		expectRefused({ add: [add("c", ["t99"])] }, /t99 does not exist/);
		// Whole-edit refusal: ledger still has only the 2 initial tasks.
		assert.equal(ledger.collective("c1")?.tasks.length, 2);

		// A cancel racing a successful terminal attempt loses.
		record({ kind: "attempt.end", member: "m1", attempt: "a1", run: "r1", outcome: "succeeded" }, "t1");
		const cancelSettled = checkGraphEdit(view(), reviseBody({ cancel: ["t1"] }));
		assert.ok(cancelSettled !== null && /already|done|settled|terminal/.test(cancelSettled), cancelSettled ?? "");

		// A successful close still needs t2 to settle.
		assert.throws(close, (err: unknown) => err instanceof AgentLedgerError && /cannot close/.test(err.message));

		// Cancel t2 and close cleanly; edits on closed collective are refused.
		record(reviseBody({ cancel: ["t2"] }));
		close();
		const afterClose = checkGraphEdit(view(), reviseBody({ add: [add("too late", [])] }));
		assert.ok(afterClose !== null && /closed/.test(afterClose));
	});

	it("refuses a graph revise naming a collective the ledger never opened, and records nothing", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-r3-missing-");
		const result = await reviseCollectiveGraph({
			ledger: "r3-missing",
			collective: "c404",
			add: [{ title: "orphan step", brief: DIGEST_A }],
		});
		assert.deepEqual(result, { ok: false, reason: "c404 does not exist" });
		const ledger = await hostLedger("r3-missing");
		assert.equal(ledger.collective("c404"), undefined);
	});
});
