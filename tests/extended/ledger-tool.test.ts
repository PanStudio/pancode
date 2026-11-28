// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import { createWorkerSafety, createWorkerToolRegistry } from "../../src/engine/worker-tools.js";
import type {
	AgentLedgerBody,
	AgentLedgerEntry,
	AgentLedgerPort,
	WorkerControlFrame,
	WorkerLedgerPage,
} from "../../src/lib/worker-wire/protocol.js";
import { LEDGER_PROPOSALS_PER_ATTEMPT } from "../../src/lib/worker-wire/protocol.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { createWorkerAgentLedgerPort } from "../../src/worker/ledger-mirror.js";

/**
 * The ledger tool through a worker registry bound to the real worker-side
 * port. The orchestrator is the only stand-in: proposals land as control
 * frames in an array and are acked at once with an entry id, and the board it
 * would page back arrives through acceptPage.
 */

function workerLedger(ledger: { id: string; view: "all" } | null = { id: "ledger-1", view: "all" }) {
	const frames: WorkerControlFrame[] = [];
	const cursors: number[] = [];
	let cursor = 0;
	const page = (fields: Partial<WorkerLedgerPage>): WorkerLedgerPage => {
		cursor += 1;
		return { view: "all", cursor, entries: [], acks: [], dropped: 0, ...fields };
	};
	const port = createWorkerAgentLedgerPort({
		...(ledger ? { ledger } : {}),
		emitControlFrame: (frame) => {
			if (frame.kind === "ledger_cursor") cursors.push(frame.cursor);
			else frames.push(frame);
			if (frame.kind === "ledger_propose") port.acceptPage(page({ acks: [{ p: frame.p, id: `e${frame.p}` }] }));
		},
	});
	return { frames, cursors, port, page, call: registryCall(port) };
}

function registryCall(port?: AgentLedgerPort) {
	const registry = createWorkerToolRegistry(
		undefined,
		createWorkerSafety(),
		undefined,
		undefined,
		undefined,
		undefined,
		port,
	);
	return async (args: Record<string, unknown>): Promise<ToolResult> => {
		const verdict = await registry.invoke({ tool: ToolNames.Ledger, args });
		if (verdict.kind !== "ok") throw new Error(`ledger was not admitted: ${JSON.stringify(verdict)}`);
		return verdict.result;
	};
}

function entry(sequence: number, agentId: string, body: AgentLedgerBody): AgentLedgerEntry {
	return {
		id: `e${sequence}`,
		sequence,
		at: `2026-09-22T00:00:0${sequence}.000Z`,
		runId: `run-${agentId}`,
		agentId,
		nodeId: "local",
		body,
	};
}

function errorMessage(result: ToolResult): string {
	if (result.kind !== "error") throw new Error(`expected error, got ${JSON.stringify(result)}`);
	return result.message;
}

describe("ledger tool", () => {
	it("proposes typed entries as control frames, repairs weak-model argument shapes first, and reports the acked id", async () => {
		const f = workerLedger();
		const claimed = await f.call({ action: "post", kind: "claim", scope: '["src/tools", "tests"]', intent: "add tests" });
		strictEqual(claimed.kind, "ok", JSON.stringify(claimed));
		if (claimed.kind === "ok") {
			deepStrictEqual(claimed.details, { action: "post", kind: "claim", id: "e1", ledger: true });
			ok(claimed.output.startsWith("posted a claim as e1"), claimed.output);
		}
		const reviewed = await f.call({ action: "post", kind: "review", target: 3, passed: false, evidence: "reran it" });
		strictEqual(reviewed.kind, "ok", JSON.stringify(reviewed));
		const finding = await f.call({ action: "post", kind: "finding", claim: "  cap is 20  ", path: "src/x.ts", line: 4 });
		strictEqual(finding.kind, "ok", JSON.stringify(finding));
		strictEqual(
			(await f.call({ action: "post", kind: "message", to: "main", text: "Ready for review", replyTo: "e3" })).kind,
			"ok",
		);
		deepStrictEqual(f.frames, [
			{ kind: "ledger_propose", p: 1, body: { kind: "claim", scope: ["src/tools", "tests"], intent: "add tests" } },
			{ kind: "ledger_propose", p: 2, body: { kind: "review", target: "e3", passed: false, evidence: "reran it" } },
			{ kind: "ledger_propose", p: 3, body: { kind: "finding", claim: "cap is 20", path: "src/x.ts", line: 4 } },
			{ kind: "ledger_propose", p: 4, body: { kind: "message", to: "main", text: "Ready for review", replyTo: "e3" } },
		]);
		deepStrictEqual(f.cursors, [1, 2, 3, 4], "every applied page returns its credit");
	});

	it("answers a proposal with the refusal the orchestrator acked", async () => {
		const frames: WorkerControlFrame[] = [];
		const port = createWorkerAgentLedgerPort({
			ledger: { id: "ledger-1", view: "all" },
			emitControlFrame: (frame) => {
				frames.push(frame);
				if (frame.kind === "ledger_propose")
					port.acceptPage({
						view: "all",
						cursor: 1,
						entries: [],
						acks: [{ p: frame.p, refusal: "ledger-full" }],
						dropped: 0,
					});
			},
		});
		match(errorMessage(await registryCall(port)({ action: "post", kind: "finding", claim: "x" })), /ledger is full/);
	});

	it("reads the pushed board with its watermark and narrows it by kind and sequence", async () => {
		const f = workerLedger();
		const empty = await f.call({ action: "read" });
		strictEqual(empty.kind, "ok");
		if (empty.kind === "ok")
			match(empty.output, /No peer contributions yet\.\n\nboard as of sequence 0 \(open; delivered snapshot\)/);
		f.port.acceptPage(
			f.page({
				entries: [
					entry(1, "scout", { kind: "claim", scope: ["src/parser"], intent: "rewrite the tokenizer" }),
					entry(2, "reviewer", { kind: "finding", claim: "tokenizer drops tabs", path: "src/parser/lex.ts", line: 12 }),
				],
			}),
		);
		// A replayed entry is deduped by sequence rather than listed twice.
		f.port.acceptPage(f.page({ entries: [entry(2, "reviewer", { kind: "finding", claim: "tokenizer drops tabs" })] }));
		// A page for another view returns its credit but never reaches the mirror.
		f.port.acceptPage(f.page({ view: "other", entries: [entry(3, "spy", { kind: "finding", claim: "leaked view" })] }));
		const board = await f.call({ action: "read" });
		strictEqual(board.kind, "ok");
		if (board.kind !== "ok") return;
		deepStrictEqual(board.details, { action: "read", ledger: true });
		match(board.output, /rewrite the tokenizer/);
		match(board.output, /tokenizer drops tabs/);
		match(board.output, /board as of sequence 2 \(open; delivered snapshot\)/);
		const findings = await f.call({ action: "read", kinds: '["finding"]' });
		ok(findings.kind === "ok" && !findings.output.includes("rewrite the tokenizer"), JSON.stringify(findings));
		const since = await f.call({ action: "read", since: 1 });
		ok(since.kind === "ok" && !since.output.includes("rewrite the tokenizer"), JSON.stringify(since));
		ok(since.kind === "ok" && since.output.includes("tokenizer drops tabs"), JSON.stringify(since));
		ok(!board.output.includes("leaked view"), board.output);
		strictEqual(f.frames.length, 0, "reads never post");
		deepStrictEqual(f.cursors, [1, 2, 3]);
	});

	it("refuses each malformed post by naming the field, and posts nothing", async () => {
		const f = workerLedger();
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[{ action: "write" }, /action must be one of post, read; got 'write'/],
			[{ action: "post", kind: "note" }, /kind must be one of claim, finding, review, message; got 'note'/],
			[{ action: "post", kind: "claim", scope: ["src"] }, /a claim requires intent/],
			[{ action: "post", kind: "claim", intent: "x" }, /a claim requires scope/],
			[{ action: "post", kind: "finding" }, /a finding requires claim/],
			[{ action: "post", kind: "finding", claim: "x", line: 0 }, /finding line must be a positive safe integer/],
			[{ action: "post", kind: "review", passed: true, evidence: "x" }, /a review requires target/],
			[{ action: "post", kind: "review", target: "e1", evidence: "x" }, /a review requires passed/],
			[{ action: "post", kind: "review", target: "e1", passed: true }, /a review requires evidence/],
			[
				{ action: "post", kind: "review", target: "latest", passed: true, evidence: "x" },
				/review target must be a ledger entry id/,
			],
			[
				{ action: "post", kind: "claim", scope: ["src"], intent: "i".repeat(201) },
				/claim intent must be 1\.\.200 characters; got 201/,
			],
			[{ action: "post", kind: "finding", claim: "c".repeat(401) }, /finding claim must be 1\.\.400 characters; got 401/],
		];
		for (const [args, expected] of cases) match(errorMessage(await f.call(args)), expected, JSON.stringify(args));
		deepStrictEqual(f.frames, []);
	});

	it("stops at the per-attempt proposal budget with a refusal the model can act on", async () => {
		const f = workerLedger();
		for (let i = 0; i < LEDGER_PROPOSALS_PER_ATTEMPT; i += 1) {
			strictEqual((await f.call({ action: "post", kind: "finding", claim: `observation ${i}` })).kind, "ok");
		}
		match(
			errorMessage(await f.call({ action: "post", kind: "finding", claim: "one too many" })),
			/used all 20 of its ledger posts/,
		);
		strictEqual(f.frames.length, LEDGER_PROPOSALS_PER_ATTEMPT);
	});

	it("resolves a proposal pending at channel close as outcome unknown, and refuses later ones as unsent", async () => {
		const frames: WorkerControlFrame[] = [];
		const port = createWorkerAgentLedgerPort({
			ledger: { id: "ledger-1", view: "all" },
			emitControlFrame: (frame) => frames.push(frame),
		});
		const pending = port.post({ kind: "finding", claim: "in flight" });
		strictEqual(frames.length, 1, "the proposal is on the wire before the channel closes");
		port.channelClosed();
		deepStrictEqual(await pending, { ok: false, reason: "outcome-unknown" });
		match(
			errorMessage(await registryCall(port)({ action: "post", kind: "finding", claim: "after" })),
			/channel is closed; the entry was not posted/,
		);
		strictEqual(frames.length, 1, "nothing is proposed after the channel closed");
	});

	it("answers without a board when the run has no peers, whether or not a port is bound", async () => {
		for (const call of [workerLedger(null).call, registryCall()]) {
			const read = await call({ action: "read" });
			deepStrictEqual(read, {
				kind: "ok",
				output: "There is no coordination ledger for this run: no peers are running alongside it.",
				details: { action: "read", ledger: false },
			});
			match(
				errorMessage(await call({ action: "post", kind: "finding", claim: "x" })),
				/^ledger: There is no coordination ledger/,
			);
		}
	});
});
