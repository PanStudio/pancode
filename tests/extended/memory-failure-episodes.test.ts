// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createMemoryInterventionRegistration } from "../../src/domains/memory/intervention.js";
import { TaskMemoryBank } from "../../src/domains/memory/task-bank.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import type { MiddlewareHookInput } from "../../src/domains/middleware/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { readTool } from "../../src/tools/read.js";
import { createRegistry } from "../../src/tools/registry.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function fixture() {
	const bank = new TaskMemoryBank();
	const memory = createMemoryInterventionRegistration({ bank, windowSteps: 20 });
	let call = 0;
	memory.evaluate({ hook: "turn_start", sessionId: "A", text: "Fix the failing check." });
	const receipt = (resultKind: string | undefined, command = "pnpm test") => {
		const input: MiddlewareHookInput = {
			hook: "after_tool",
			sessionId: "A",
			toolName: "bash",
			toolCallId: String(++call),
			toolArgs: { command },
			...(resultKind === undefined ? {} : { metadata: { resultKind, errorMessage: "fixture check failed" } }),
		};
		return memory.evaluate(input);
	};
	return { bank, memory, receipt };
}

test("an observed same-operation success closes an episode and two fresh errors can warn in the same turn", () => {
	const { bank, memory, receipt } = fixture();
	try {
		deepStrictEqual(receipt("error"), []);
		strictEqual(receipt("error")[0]?.kind, "annotate_tool_result");
		const historical = bank.snapshot().procedural[0];
		ok(historical);
		deepStrictEqual(receipt("ok"), []);
		deepStrictEqual(bank.snapshot().procedural, [], "success retires the resolved procedural entry");
		deepStrictEqual(receipt("error"), [], "old trajectory errors cannot count into the fresh episode");
		deepStrictEqual(memory.evaluate({ hook: "turn_end", sessionId: "A" }), []);
		strictEqual(
			receipt("error")[0]?.kind,
			"annotate_tool_result",
			"new two-error episode may warn without a new turn_start",
		);
		const entries = bank.snapshot().procedural;
		strictEqual(entries.length, 1);
		const fresh = entries[0];
		ok(fresh);
		match(fresh.content, /failed 2 times; first observed at step 4/);
		notStrictEqual(fresh.id, historical.id);
	} finally {
		memory.dispose();
	}
});

test("a repeat the operator asked for this turn gets no repeated-failure annotation or reminder", () => {
	const { memory, receipt } = fixture();
	try {
		memory.evaluate({ hook: "turn_start", sessionId: "A", text: "Run pnpm test, then run it a second time to confirm." });
		deepStrictEqual(receipt("error"), []);
		deepStrictEqual(receipt("error"), []);
		deepStrictEqual(memory.evaluate({ hook: "turn_end", sessionId: "A" }), []);
		memory.evaluate({ hook: "turn_start", sessionId: "A", text: "Now fix it." });
		strictEqual(receipt("error")[0]?.kind, "annotate_tool_result", "the next turn warns again");
	} finally {
		memory.dispose();
	}
});

for (const text of [
	"Fix the retry handler.",
	"Run retry handler tests.",
	"Do not run pnpm test again.",
	"Run pnpm test without trying again.",
]) {
	test(`repeat wording in an unrelated or negated task retains warnings: ${text}`, () => {
		const { memory, receipt } = fixture();
		try {
			memory.evaluate({ hook: "turn_start", sessionId: "A", text: "Run pnpm test twice." });
			deepStrictEqual(receipt("error"), []);
			deepStrictEqual(receipt("error"), []);
			memory.evaluate({ hook: "turn_start", sessionId: "A", text });
			strictEqual(receipt("error")[0]?.kind, "annotate_tool_result");
		} finally {
			memory.dispose();
		}
	});
}

test("repeat suppression survives a continuation but clears on a fresh empty turn", () => {
	const { memory, receipt } = fixture();
	try {
		memory.evaluate({ hook: "turn_start", sessionId: "A", text: "Please rerun pnpm test." });
		receipt("error");
		memory.evaluate({ hook: "turn_start", sessionId: "A", text: "", metadata: { requestContinuation: true } });
		deepStrictEqual(receipt("error"), []);
		memory.evaluate({ hook: "turn_start", sessionId: "A", text: "" });
		strictEqual(receipt("error")[0]?.kind, "annotate_tool_result");
	} finally {
		memory.dispose();
	}
});

test("turn-end scanning does not revive a closed episode hidden behind another operation's annotation", () => {
	const { memory, receipt } = fixture();
	try {
		receipt("error", "command A");
		receipt("error", "command A");
		receipt("error", "command B");
		receipt("error", "command B");
		receipt("ok", "command A");
		deepStrictEqual(memory.evaluate({ hook: "turn_end", sessionId: "A" }), []);
		deepStrictEqual(receipt("error", "command A"), []);
		deepStrictEqual(memory.evaluate({ hook: "turn_end", sessionId: "A" }), []);
		strictEqual(receipt("error", "command A")[0]?.kind, "annotate_tool_result");
	} finally {
		memory.dispose();
	}
});

for (const resultKind of [undefined, "unknown", "success", "OK", ""] as const) {
	test(`resultKind ${String(resultKind)} does not close a failure episode`, () => {
		const { bank, memory, receipt } = fixture();
		try {
			receipt("error");
			receipt(resultKind);
			strictEqual(receipt("error")[0]?.kind, "annotate_tool_result");
			strictEqual(bank.snapshot().procedural.length, 1);
			match(bank.snapshot().procedural[0]?.content ?? "", /failed 2 times; first observed at step 1/);
		} finally {
			memory.dispose();
		}
	});
}

test("successful receipts for different commands/tools and prose completion do not close the failing operation", () => {
	const { bank, memory, receipt } = fixture();
	try {
		receipt("error");
		receipt("ok", "pnpm lint");
		memory.evaluate({
			hook: "after_tool",
			sessionId: "A",
			toolName: "read",
			toolArgs: { command: "pnpm test" },
			metadata: { resultKind: "ok" },
		});
		memory.evaluate({ hook: "turn_end", sessionId: "A", text: "All tests passed; the work is complete." });
		strictEqual(receipt("error")[0]?.kind, "annotate_tool_result");
		strictEqual(bank.snapshot().procedural.length, 1);
	} finally {
		memory.dispose();
	}
});

test("canonical argument ordering retains the existing operation identity", () => {
	const { bank, memory } = fixture();
	try {
		const observe = (args: Record<string, unknown>, resultKind: string) =>
			memory.evaluate({
				hook: "after_tool",
				sessionId: "A",
				toolName: "bash",
				toolArgs: args,
				metadata: { resultKind, errorMessage: "fixture error" },
			});
		observe({ command: "pnpm test", cwd: "/fixture" }, "error");
		const firstId = bank.snapshot().procedural[0]?.id;
		ok(firstId);
		observe({ cwd: "/fixture", command: "pnpm test" }, "ok");
		deepStrictEqual(bank.snapshot().procedural, []);
		deepStrictEqual(observe({ command: "pnpm test", cwd: "/fixture" }, "error"), []);
		strictEqual(observe({ cwd: "/fixture", command: "pnpm test" }, "error")[0]?.kind, "annotate_tool_result");
		strictEqual(bank.snapshot().procedural.length, 1);
		notStrictEqual(bank.snapshot().procedural[0]?.id, firstId);
	} finally {
		memory.dispose();
	}
});

test("registry-produced error/ok receipts close and reopen the actual same read operation", async () => {
	const scratch = await isolatePancodeEnv("pancode-memory-failure-episode-");
	const bank = new TaskMemoryBank();
	const memory = createMemoryInterventionRegistration({ bank, windowSteps: 20 });
	try {
		const middleware = createMiddlewareBundle({ registrations: [memory] }).contract;
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: scratch.dir }), middleware });
		registry.register(readTool);
		const path = join(scratch.dir, "same-file.txt");
		const invoke = async () => {
			const verdict = await registry.invoke({ tool: "read", args: { path } });
			ok(verdict.kind === "ok");
			return verdict.result;
		};
		const first = await invoke();
		strictEqual(first.kind, "error");
		const second = await invoke();
		ok(second.kind === "error");
		ok(second.message.includes("[middleware:warn] Memory:"));
		const oldId = bank.snapshot().procedural[0]?.id;
		writeFileSync(path, "A successful read receipt is evidence of this read only.\n");
		strictEqual((await invoke()).kind, "ok");
		rmSync(path);
		const fresh = await invoke();
		ok(fresh.kind === "error");
		ok(!fresh.message.includes("[middleware:warn] Memory:"));
		const repeated = await invoke();
		ok(repeated.kind === "error");
		ok(repeated.message.includes("[middleware:warn] Memory:"));
		strictEqual(bank.snapshot().procedural.length, 1);
		notStrictEqual(bank.snapshot().procedural[0]?.id, oldId);
	} finally {
		memory.dispose();
		scratch.restore();
	}
});

test("post-compaction restoration omits procedural failures retired by success or predating a workspace change while keeping fresh ones (276)", () => {
	const { bank, memory, receipt } = fixture();
	try {
		const scope = { sessionId: "A", branchAnchorTurnId: "root" };
		memory.bindCommitScope(scope);
		const note = bank.saveProcedural("Keep TMPDIR isolated when running tests.");
		// 1. Exact-fingerprint success retires the procedural entry from the bank.
		receipt("error", "pnpm lint");
		receipt("error", "pnpm test");
		receipt("ok", "pnpm lint");
		memory.notifyContextCommitted({ ...scope, kind: "summary", commitId: "c1", outcome: "summarized" });
		const offer1 = memory.prepareRestoration(null, 2000);
		ok(offer1);
		strictEqual(offer1.message.includes("pnpm lint"), false, "resolved failure must not be re-injected");
		match(offer1.message, /pnpm test/, "still-unresolved failure stays restored");
		ok(offer1.citedEntryIds.includes(note.id), "non-failure procedural guidance stays restored");
		ok(memory.acknowledgeRestoration(offer1));

		// 2. A failed edit retried with corrected oldText has a different fingerprint, so the workspace change
		//    (successful write) must still suppress the pre-change failed edit from restoration while keeping
		//    failures observed after the edit and non-failure procedural entries.
		memory.evaluate({
			hook: "after_tool",
			sessionId: "A",
			toolName: "edit",
			toolCallId: "e-bad",
			toolArgs: { path: "src/a.ts", edits: [{ oldText: "stale", newText: "new" }] },
			metadata: { resultKind: "error", actionClass: "write", errorMessage: "Could not find the exact text" },
		});
		const failedEditId = bank.snapshot().procedural.find((entry) => entry.content.includes("Could not find"))?.id;
		ok(failedEditId);
		memory.evaluate({
			hook: "after_tool",
			sessionId: "A",
			toolName: "edit",
			toolCallId: "e-ok",
			toolArgs: { path: "src/a.ts", edits: [{ oldText: "actual", newText: "new" }] },
			metadata: { resultKind: "ok", actionClass: "write" },
		});
		receipt("error", "pnpm typecheck");
		memory.notifyContextCommitted({ ...scope, kind: "summary", commitId: "c2", outcome: "summarized" });
		const offer2 = memory.prepareRestoration(null, 2000);
		ok(offer2);
		strictEqual(offer2.message.includes("Could not find"), false, "pre-change failed edit must be omitted");
		strictEqual(offer2.message.includes("pnpm test"), false, "pre-change failed bash must be omitted");
		ok(offer2.omittedEntryIds.includes(failedEditId));
		match(offer2.message, /pnpm typecheck/, "post-change failure stays restored");
		ok(offer2.citedEntryIds.includes(note.id), "non-failure procedural guidance survives workspace changes");
		ok(memory.acknowledgeRestoration(offer2));
	} finally {
		memory.dispose();
	}
});
